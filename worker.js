const ADDON_LOGO_URL =
  "https://raw.githubusercontent.com/theworldiwouldcreate/Detailsubs/main/logo.png";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    // 1. Configuration Page
    if (path === "/" || path === "/configure") {
      return new Response(getConfigHtml(url.origin), {
        headers: { ...cors, "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 2. Parse /:config/...
    const parts = path.split("/").filter(Boolean);
    if (parts.length < 2) {
      return new Response("Not Found", { status: 404, headers: cors });
    }

    const configStr = parts[0];
    const cfg = decodeConfig(configStr);
    const route = parts[1];

    // 3. Manifest Endpoint
    if (route === "manifest.json") {
      const manifest = {
        id: "community.detailsubs." + simpleHash(cfg.name + cfg.lang + cfg.limit),
        version: "2.0.0",
        name: cfg.name || "DetailSubs",
        description: `DetailSubs (${cfg.lang.toUpperCase()}): First-mention character trivia, budget/ROI, Oscars, crew, Wikipedia BTS trivia, soundtracks & remaining episodes.`,
        logo: ADDON_LOGO_URL,
        resources: ["subtitles"],
        types: ["movie", "series"],
        idPrefixes: ["tt"],
        catalogs: [],
        behaviorHints: { configurable: true, configurationRequired: false },
      };
      return new Response(JSON.stringify(manifest), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // 4. Subtitles List Endpoint
    if (route === "subtitles" && parts.length >= 4) {
      const type = parts[2];
      const rawId = decodeURIComponent(parts[3].replace(/\.json$/, ""));
      const subs = await fetchSubtitles(type, rawId, cfg, url.origin, configStr);
      return new Response(JSON.stringify({ subtitles: subs }), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // 5. Subtitle Proxy & Smart Injector Endpoint
    if (route === "sub") {
      const subUrl = url.searchParams.get("u");
      const type = url.searchParams.get("t");
      const rawId = url.searchParams.get("id");
      if (!subUrl) return new Response("Missing url", { status: 400, headers: cors });

      const processedSrt = await processSubtitle(subUrl, type, rawId, cfg, ctx);
      return new Response(processedSrt, {
        headers: {
          ...cors,
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    return new Response("Not Found", { status: 404, headers: cors });
  },
};

// ---------------- CONFIG HELPERS ----------------

function decodeConfig(str) {
  const defaults = {
    name: "DetailSubs",
    wyzieKey: "",
    subdlKey: "",
    omdbKey: "",
    lang: "en",
    sdh: "prioritize",
    limit: 15,
    incInfo: true,
    incIntroCast: true,
    incCharMention: true,
    incCrew: true,
    incFacts: true,
    incAwards: true,
    incWikiTrivia: true,
    incSoundtrack: true,
    incStatus: true,
    incRecap: true,
    incRemaining: true,
    incSongs: true,
    excAds: true,
    excWeird: true,
    excLyrics: false,
  };
  try {
    const json = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
    return { ...defaults, ...JSON.parse(json) };
  } catch {
    return defaults;
  }
}

function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

function matchesLang(rawLang, target) {
  if (!rawLang) return false;
  const val = String(rawLang).toLowerCase().trim();
  const aliases = {
    en: ["en", "eng", "english", "en-us", "en-gb"],
    te: ["te", "tel", "telugu"],
    hi: ["hi", "hin", "hindi"],
    ta: ["ta", "tam", "tamil"],
    es: ["es", "spa", "spanish", "es-la", "es-es"],
    fr: ["fr", "fre", "fra", "french"],
    de: ["de", "ger", "deu", "german"],
    ko: ["ko", "kor", "korean"],
    ja: ["ja", "jpn", "japanese"],
  };
  const list = aliases[target] || [target];
  return list.some((code) => val === code || val.startsWith(code + "-") || val.startsWith(code + "_"));
}

// ---------------- SUBTITLE FETCHING ----------------

async function fetchSubtitles(type, rawId, cfg, origin, configStr) {
  const [imdbId, season, episode] = rawId.split(":");
  const tasks = [];

  if (cfg.wyzieKey && cfg.wyzieKey.trim()) {
    tasks.push(
      (async () => {
        const q = new URLSearchParams({
          id: imdbId,
          language: cfg.lang,
          key: cfg.wyzieKey.trim(),
        });
        if (type === "series" && season && episode) {
          q.set("season", season);
          q.set("episode", episode);
        }
        const res = await fetch(`https://sub.wyzie.io/search?${q.toString()}`);
        if (!res.ok) return [];
        const data = await res.json();
        if (!Array.isArray(data)) return [];
        return data.map((s, i) => ({
          id: `wyz-${i}`,
          url: s.url,
          lang: s.language || cfg.lang,
          isSDH: Boolean(s.isHearingImpaired),
          source: "Wyzie",
        }));
      })()
    );
  }

  if (cfg.subdlKey && cfg.subdlKey.trim()) {
    tasks.push(
      (async () => {
        const q = new URLSearchParams({
          api_key: cfg.subdlKey.trim(),
          imdb_id: imdbId,
          languages: cfg.lang.toUpperCase(),
          subs_per_page: "20",
        });
        if (type === "series" && season && episode) {
          q.set("season_number", season);
          q.set("episode_number", episode);
        }
        const res = await fetch(`https://api.subdl.com/api/v1/subtitles?${q.toString()}`);
        if (!res.ok) return [];
        const data = await res.json();
        return (data.subtitles || []).map((s, i) => ({
          id: `subdl-${i}`,
          url: s.url.startsWith("http") ? s.url : `https://dl.subdl.com${s.url}`,
          lang: cfg.lang,
          isSDH: Boolean(s.hi) || /sdh|hi/i.test(s.release_name || ""),
          source: "SubDL",
        }));
      })()
    );
  }

  tasks.push(
    (async () => {
      const res = await fetch(
        `https://opensubtitles-v3.strem.io/subtitles/${type}/${encodeURIComponent(rawId)}.json`
      );
      if (!res.ok) return [];
      const data = await res.json();
      return (data.subtitles || [])
        .filter((s) => s.url && matchesLang(s.lang, cfg.lang))
        .map((s, i) => ({
          id: `OSv3-${i}`,
          url: s.url,
          lang: s.lang || cfg.lang,
          isSDH: /sdh|hi|hearing|cc/i.test(`${s.id || ""} ${s.url || ""}`),
          source: "OSv3",
        }));
    })()
  );

  const settled = await Promise.allSettled(tasks);
  let results = [];
  const seenUrls = new Set();

  for (const item of settled) {
    if (item.status !== "fulfilled" || !Array.isArray(item.value)) continue;
    for (const sub of item.value) {
      if (!sub.url || seenUrls.has(sub.url)) continue;
      seenUrls.add(sub.url);
      results.push(sub);
    }
  }

  if (cfg.sdh === "only") {
    results = results.filter((r) => r.isSDH);
  } else if (cfg.sdh === "exclude") {
    results = results.filter((r) => !r.isSDH);
  } else if (cfg.sdh === "prioritize") {
    results.sort((a, b) => Number(b.isSDH) - Number(a.isSDH));
  }

  const capped = results.slice(0, Number(cfg.limit) || 15);

  return capped.map((sub, idx) => {
    const proxyUrl = `${origin}/${configStr}/sub?u=${encodeURIComponent(sub.url)}&t=${type}&id=${encodeURIComponent(rawId)}`;
    return {
      id: `${sub.source}-${idx + 1}${sub.isSDH ? "-SDH" : ""}`,
      url: proxyUrl,
      lang: sub.lang,
    };
  });
}

// ---------------- SUBTITLE FETCH + DECOMPRESS ----------------

async function fetchSubtitleText(subUrl) {
  try {
    const res = await fetch(subUrl, {
      headers: { "User-Agent": "Mozilla/5.0 Stremio-DetailSubs/2.0" },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return "";
    if (subUrl.endsWith(".gz") && res.body) {
      const ds = new DecompressionStream("gzip");
      return await new Response(res.body.pipeThrough(ds)).text();
    }
    return await res.text();
  } catch {
    return "";
  }
}

// ---------------- CACHED METADATA LOADER ----------------

async function getCachedMetaBundle(type, rawId, cfg, ctx) {
  const cacheKeyUrl = `https://detailsubs.cache/meta/v2/${type}/${encodeURIComponent(rawId)}?omdb=${cfg.omdbKey ? "1" : "0"}`;
  const cache = caches.default;

  try {
    const hit = await cache.match(cacheKeyUrl);
    if (hit) return await hit.json();
  } catch {}

  const bundle = await buildRawMetaBundle(type, rawId, cfg);

  try {
    const resp = new Response(JSON.stringify(bundle), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=86400",
      },
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(cache.put(cacheKeyUrl, resp));
    } else {
      await cache.put(cacheKeyUrl, resp);
    }
  } catch {}

  return bundle;
}

// ---------------- SUBTITLE PROCESSING & BALANCED INJECTION ----------------

async function processSubtitle(subUrl, type, rawId, cfg, ctx) {
  const [subRes, rawMeta] = await Promise.all([
    fetchSubtitleText(subUrl),
    getCachedMetaBundle(type, rawId, cfg, ctx),
  ]);

  if (!subRes) return "1\n00:00:01,000 --> 00:00:05,000\nSubtitle failed to load.\n";

  let text = subRes.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/^WEBVTT[^\n]*\n+/, "");
  const blocks = text.split(/\n{2,}/).filter((b) => b.includes("-->"));

  const adRegex = /(opensubtitles|subscene|yify|addic7ed|subdl|synced\s*(and|&)?\s*corrected|www\.|https?:\/\/|advertise your product|support us and become vip)/i;

  const parsedCues = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;

    const timing = lines[timeIdx].replace(
      /(\d{1,2}:\d{2}:\d{2})[.,](\d{1,3})/g,
      (_, hms, ms) => `${hms.padStart(8, "0")},${ms.padEnd(3, "0")}`
    );
    const [startStr, endStr] = timing.split("-->").map((s) => s.trim().split(" ")[0]);
    const startSec = srtToSec(startStr);
    const endSec = srtToSec(endStr);
    if (endSec <= startSec) continue;

    let body = lines.slice(timeIdx + 1).join("\n").trim();
    if (cfg.excAds && adRegex.test(body)) continue;
    if (cfg.excLyrics && /[♪♫]/.test(body)) continue;

    if (cfg.excWeird) {
      body = body.replace(/\{\\[^}]+\}/g, "").replace(/<\/?font[^>]*>/gi, "").trim();
    }

    if (cfg.incSongs && (/[♪♫]/.test(body) || /\[[^\]]*playing[^\]]*\]/i.test(body))) {
      if (!body.startsWith("🎵")) body = "🎵 " + body;
    }

    if (!body) continue;
    parsedCues.push({ timing: `${startStr} --> ${endStr}`, startSec, endSec, body });
  }

  parsedCues.sort((a, b) => a.startSec - b.startSec);

  // Build selected card lists based on user's checkboxes
  const introCards = [];
  if (cfg.incInfo && rawMeta.infoCard) introCards.push(rawMeta.infoCard);
  if (cfg.incIntroCast && rawMeta.introCastCard) introCards.push(rawMeta.introCastCard);
  if (cfg.incFacts && rawMeta.startFactCard) introCards.push(rawMeta.startFactCard);
  if (cfg.incStatus && rawMeta.statusCard) introCards.push(rawMeta.statusCard);
  if (cfg.incRecap && rawMeta.recapCard) introCards.push(rawMeta.recapCard);

  const outroCards = [];
  if (cfg.incSoundtrack && rawMeta.soundtrackCard) outroCards.push(rawMeta.soundtrackCard);
  if (cfg.incRemaining && rawMeta.remainingCard) outroCards.push(rawMeta.remainingCard);

  // Occupied intervals (all original cues + injected cards) with strict 0.45s safety margin
  const occupied = parsedCues.map((c) => ({ start: c.startSec, end: c.endSec }));
  const finalCues = parsedCues.map((c) => ({
    startSec: c.startSec,
    timing: c.timing,
    body: c.body,
  }));

  const canPlace = (start, end, pad = 0.45) => {
    if (start < 0.35 || end - start < 2.4) return false;
    for (const iv of occupied) {
      if (end + pad > iv.start && start - pad < iv.end) return false;
    }
    return true;
  };

  const reserve = (start, end, body) => {
    occupied.push({ start, end });
    finalCues.push({
      startSec: start,
      timing: `${secToSrt(start)} --> ${secToSrt(end)}`,
      body,
    });
  };

  const firstDialogueSec = parsedCues.length > 0 ? parsedCues[0].startSec : 35;
  const lastCueEndSec =
    parsedCues.length > 0 ? Math.max(...parsedCues.map((c) => c.endSec)) : 30;

  // 1. Place Opening Intro Cards before first dialogue line
  const queuedIntro = [...introCards];
  if (queuedIntro.length > 0 && firstDialogueSec >= 3.6) {
    const availablePre = firstDialogueSec - 0.95;
    const maxPreFit = Math.floor(availablePre / 3.1);
    if (maxPreFit > 0) {
      const count = Math.min(queuedIntro.length, maxPreFit);
      const step = Math.min(4.8, availablePre / count);
      const dur = Math.max(2.6, step - 0.3);
      let cursor = 0.5;
      for (let i = 0; i < count; i++) {
        if (canPlace(cursor, cursor + dur, 0.45)) {
          reserve(cursor, cursor + dur, queuedIntro.shift());
        }
        cursor += step;
      }
    }
  }

  // Collect all clean silent pauses between dialogues (>= 4.2s)
  const rawGaps = [];
  for (let i = 0; i < parsedCues.length - 1; i++) {
    const gapStart = parsedCues[i].endSec;
    const gapEnd = parsedCues[i + 1].startSec;
    if (gapEnd - gapStart >= 4.2) {
      rawGaps.push({ gapStart, gapEnd, duration: gapEnd - gapStart });
    }
  }

  // 2. Any Intro Cards delayed by a cold open go into the earliest silent pauses
  let lastInjectedStart = 0;
  if (queuedIntro.length > 0 && rawGaps.length > 0) {
    for (const gap of rawGaps) {
      if (queuedIntro.length === 0) break;
      let cursor = gap.gapStart + 0.55;
      const limitEnd = gap.gapEnd - 0.55;
      while (queuedIntro.length > 0 && limitEnd - cursor >= 2.8) {
        const dur = Math.min(4.5, limitEnd - cursor);
        if (canPlace(cursor, cursor + dur, 0.45)) {
          reserve(cursor, cursor + dur, queuedIntro.shift());
          lastInjectedStart = cursor;
          cursor += dur + 0.35;
        } else {
          cursor += 0.5;
        }
      }
    }
  }

  // 3. Anti-Overwhelm Mid-Show Budget & Spacing Scheduler
  const totalMinutes = Math.max(15, lastCueEndSec / 60);
  // Cap total mid-show cards (~1 card per 8.5 mins, max 12) and enforce >= 35s spacing
  const maxMidCards = Math.min(12, Math.max(4, Math.floor(totalMinutes / 8.5)));
  const minCooldownSec = 35;
  const placedMidStarts = [];

  const isWellSpaced = (candidateStart) => {
    if (candidateStart < Math.max(lastInjectedStart + 12, firstDialogueSec + 4)) return false;
    if (candidateStart > lastCueEndSec - 12) return false;
    for (const t of placedMidStarts) {
      if (Math.abs(candidateStart - t) < minCooldownSec) return false;
    }
    return true;
  };

  let midPlacedCount = 0;
  const unmentionedActors = [];

  // 3A. First-Mention Character Trivia (triggered right after character's name is first spoken)
  if (cfg.incCharMention && Array.isArray(rawMeta.characters) && parsedCues.length > 0) {
    for (const charObj of rawMeta.characters) {
      if (midPlacedCount >= maxMidCards) {
        unmentionedActors.push(charObj);
        continue;
      }

      const mentionSec = findFirstCharacterMention(parsedCues, charObj.tokens);
      if (mentionSec !== null) {
        // Find nearest silent gap within 65 seconds after the character is mentioned
        const targetGap = rawGaps.find(
          (g) =>
            g.gapStart >= mentionSec - 0.5 &&
            g.gapStart <= mentionSec + 65 &&
            g.duration >= 4.4 &&
            isWellSpaced(g.gapStart + 0.65)
        );

        if (targetGap) {
          const s = targetGap.gapStart + 0.65;
          const e = Math.min(targetGap.gapEnd - 0.55, s + 6.2);
          if (canPlace(s, e, 0.45)) {
            reserve(s, e, charObj.card);
            placedMidStarts.push(s);
            midPlacedCount++;
            continue;
          }
        }
      }
      unmentionedActors.push(charObj);
    }
  }

  // 3B. Build balanced pool of remaining mid-show cards (Ratings/Oscars, Budget/ROI, Facts, Crew, Wiki BTS, Unmentioned Cast)
  const midPool = [];
  if (cfg.incAwards && rawMeta.awardsCard) midPool.push(rawMeta.awardsCard);
  if (cfg.incFacts && rawMeta.financeCard) midPool.push(rawMeta.financeCard);
  if (cfg.incCrew && Array.isArray(rawMeta.crewCards)) midPool.push(...rawMeta.crewCards);
  if (cfg.incFacts && rawMeta.detailsFactCard) midPool.push(rawMeta.detailsFactCard);
  if (cfg.incWikiTrivia && Array.isArray(rawMeta.wikiTriviaCards)) {
    midPool.push(...rawMeta.wikiTriviaCards);
  }
  if (cfg.incCharMention && unmentionedActors.length > 0) {
    for (const u of unmentionedActors) midPool.push(u.card);
  }

  const remainingBudget = Math.max(0, maxMidCards - midPlacedCount);
  const cardsToDistribute = midPool.slice(0, remainingBudget);

  if (cardsToDistribute.length > 0 && rawGaps.length > 0) {
    // Prefer larger pauses (>= 6.8s) first, then >= 4.6s
    let usableGaps = rawGaps.filter(
      (g) => g.duration >= 6.8 && isWellSpaced(g.gapStart + 0.7)
    );
    if (usableGaps.length < cardsToDistribute.length) {
      usableGaps = rawGaps.filter(
        (g) => g.duration >= 4.6 && isWellSpaced(g.gapStart + 0.7)
      );
    }

    const chosenGaps = pickDistributedGaps(usableGaps, cardsToDistribute.length);
    for (let i = 0; i < chosenGaps.length; i++) {
      const gap = chosenGaps[i];
      const card = cardsToDistribute[i];
      const s = gap.gapStart + 0.7;
      const e = Math.min(gap.gapEnd - 0.55, s + 6.5);
      if (isWellSpaced(s) && canPlace(s, e, 0.45)) {
        reserve(s, e, card);
        placedMidStarts.push(s);
        midPlacedCount++;
      }
    }
  }

  // 4. End-Credits / Outro Cards (Soundtrack/Theme + Remaining Seasons & Episodes)
  let outroCursor = lastCueEndSec + 1.5;
  for (const card of outroCards) {
    if (canPlace(outroCursor, outroCursor + 6.5, 0.45)) {
      reserve(outroCursor, outroCursor + 6.5, card);
    }
    outroCursor += 7.0;
  }

  // Sort strictly chronologically
  finalCues.sort((a, b) => a.startSec - b.startSec);

  return finalCues.map((c, i) => `${i + 1}\n${c.timing}\n${c.body}`).join("\n\n");
}

function findFirstCharacterMention(parsedCues, tokens) {
  if (!tokens || tokens.length === 0) return null;
  const regexes = tokens.map(
    (t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i")
  );
  for (const cue of parsedCues) {
    const cleanLine = cue.body.replace(/<[^>]+>/g, " ");
    for (const rx of regexes) {
      if (rx.test(cleanLine)) return cue.endSec;
    }
  }
  return null;
}

function pickDistributedGaps(gaps, count) {
  if (gaps.length <= count) return gaps;
  const picked = [];
  const used = new Set();
  for (let k = 0; k < count; k++) {
    const targetIdx = Math.floor(((k + 0.5) * gaps.length) / count);
    let idx = targetIdx;
    while (used.has(idx) && idx + 1 < gaps.length) idx++;
    if (!used.has(idx)) {
      used.add(idx);
      picked.push(gaps[idx]);
    }
  }
  return picked.sort((a, b) => a.gapStart - b.gapStart);
}

function srtToSec(str) {
  if (!str) return 0;
  const [hms, ms = "0"] = str.split(",");
  const parts = hms.split(":").map(Number);
  if (parts.length !== 3) return 0;
  return parts[0] * 3600 + parts[1] * 60 + parts[2] + Number(ms) / 1000;
}

function secToSrt(sec) {
  const hrs = String(Math.floor(sec / 3600)).padStart(2, "0");
  const mins = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const secs = String(Math.floor(sec % 60)).padStart(2, "0");
  const ms = String(Math.floor((sec % 1) * 1000)).padStart(3, "0");
  return `${hrs}:${mins}:${secs},${ms}`;
}

function formatReadableDate(isoStr) {
  if (!isoStr) return "";
  const clean = isoStr.split("T")[0];
  const [y, m, d] = clean.split("-").map(Number);
  if (!y || !m || !d) return clean;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[m - 1]} ${d}, ${y}`;
}

function formatMoney(val) {
  const num = Number(val);
  if (!num || num <= 0) return "";
  if (num >= 1e9) return `$${(num / 1e9).toFixed(2).replace(/\.00$/, "")}B`;
  if (num >= 1e6) return `$${(num / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (num >= 1e3) return `$${Math.round(num / 1e3)}K`;
  return `$${Math.round(num)}`;
}

// ---------------- METADATA, TRIVIA, OSCARS & WIKIPEDIA BUILDER ----------------

async function buildRawMetaBundle(type, rawId, cfg) {
  const [imdbId, seasonStr, epStr] = rawId.split(":");
  const season = Number(seasonStr);
  const episode = Number(epStr);

  // Parallel lightweight fetches: Cinemeta + TVMaze + Wikidata Core + Wikidata Oscars + optional OMDb
  const [cmData, tvShow, wdCore, wdOscars, omdbData] = await Promise.all([
    fetchJson(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`),
    type === "series"
      ? fetchJson(`https://api.tvmaze.com/lookup/shows?imdb=${imdbId}`)
      : Promise.resolve(null),
    fetchWikidataTitleCore(imdbId),
    fetchWikidataOscars(imdbId),
    cfg.omdbKey && cfg.omdbKey.trim()
      ? fetchJson(`https://www.omdbapi.com/?i=${imdbId}&apikey=${encodeURIComponent(cfg.omdbKey.trim())}`)
      : Promise.resolve(null),
  ]);

  const meta = cmData?.meta || null;
  const titleName = meta?.name || tvShow?.name || "";
  const currentTitleLower = titleName.toLowerCase().trim();
  const yearStr = String(meta?.year || (meta?.releaseInfo || "").slice(0, 4) || "");

  // Fetch Wikipedia BTS trivia + TVMaze episodes + Top 5 Actors in parallel
  const [wikiTriviaCards, tvEpisodes, top5Actors] = await Promise.all([
    fetchWikipediaProductionTrivia(wdCore.enwikiTitle, titleName, yearStr, type),
    type === "series" && tvShow?.id
      ? fetchJson(`https://api.tvmaze.com/shows/${tvShow.id}/episodes`)
      : Promise.resolve([]),
    getTop5ActorsBase(type, tvShow?.id, meta),
  ]);

  // Batch fetch notable works (P800) for Top 5 Cast + Director + Composer + Cinematographer in ONE query
  const directorName = wdCore.director || (Array.isArray(meta?.director) ? meta.director[0] : "");
  const composerName = wdCore.composer || "";
  const cinematographerName = wdCore.cinematographer || "";

  const allPeopleNames = [
    ...top5Actors.map((a) => a.name),
    directorName,
    composerName,
    cinematographerName,
  ].filter(Boolean);

  const [wdWorksMap, tvmazeCreditsList] = await Promise.all([
    fetchPeopleWorksBatch(allPeopleNames),
    Promise.all(
      top5Actors.map((a) =>
        a.tvmazePersonId
          ? fetchJson(`https://api.tvmaze.com/people/${a.tvmazePersonId}/castcredits?embed=show`)
          : Promise.resolve([])
      )
    ),
  ]);

  const getNotableWorks = (personName, actorIdx = -1) => {
    const works = [];
    const seen = new Set();
    if (currentTitleLower) seen.add(currentTitleLower);

    const wdList = wdWorksMap.get(personName.toLowerCase()) || [];
    for (const w of wdList) {
      const k = w.toLowerCase().trim();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      works.push(w);
      if (works.length >= 2) break;
    }

    if (works.length < 2 && actorIdx >= 0 && Array.isArray(tvmazeCreditsList[actorIdx])) {
      const sorted = tvmazeCreditsList[actorIdx]
        .filter((c) => !c.self && c._embedded?.show?.name)
        .map((c) => ({
          name: c._embedded.show.name,
          rating: Number(c._embedded.show.rating?.average || 0),
        }))
        .sort((a, b) => b.rating - a.rating);

      for (const s of sorted) {
        const k = s.name.toLowerCase().trim();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        works.push(s.name);
        if (works.length >= 2) break;
      }
    }

    return works;
  };

  // 1. Opening Info Card
  let infoCard = "";
  if (meta) {
    const rating = meta.imdbRating ? `⭐ ${meta.imdbRating}/10` : "";
    const year = meta.releaseInfo || meta.year || "";
    const runtime = meta.runtime ? `• ${meta.runtime}` : "";
    infoCard = `🎬 ${meta.name} (${year}) ${rating} ${runtime}`.trim();
  }

  // 2. Opening Cast List
  const introCastCard =
    top5Actors.length > 0 ? `🎭 Cast: ${top5Actors.map((a) => a.name).join(", ")}` : "";

  // 3. Opening Start Date / Network / Creator Fact
  let startFactCard = "";
  const startBits = [];
  if (type === "series" && tvShow?.premiered) {
    const net = tvShow.webChannel?.name || tvShow.network?.name;
    startBits.push(`Started ${formatReadableDate(tvShow.premiered)}${net ? ` on ${net}` : ""}`);
  } else if (wdCore.startDate) {
    startBits.push(`Premiered ${formatReadableDate(wdCore.startDate)}`);
  } else if (meta?.released) {
    startBits.push(`Released ${formatReadableDate(meta.released)}`);
  }
  if (directorName) {
    startBits.push(`Dir: ${directorName}`);
  } else if (Array.isArray(meta?.writer) && meta.writer.length) {
    startBits.push(`Created by ${meta.writer.slice(0, 2).join(", ")}`);
  }
  if (startBits.length > 0) startFactCard = `💡 ${startBits.join(" • ")}`;

  // 4. Show Status
  let statusCard = "";
  if (type === "series" && tvShow?.status) {
    statusCard =
      tvShow.status === "Ended"
        ? "🔴 Show Status: Ended / Cancelled"
        : tvShow.status === "Running"
        ? "🟢 Show Status: Running"
        : `🟡 Show Status: ${tvShow.status}`;
  }

  // 5. Previous Episode Recap
  let recapCard = "";
  if (type === "series" && season && episode > 1 && Array.isArray(tvEpisodes)) {
    const prev = tvEpisodes.find(
      (e) => Number(e.season) === season && Number(e.number) === episode - 1
    );
    if (prev?.summary) {
      const clean = prev.summary.replace(/<[^>]+>/g, "").trim();
      const shortRecap = clean.length > 135 ? clean.slice(0, 132) + "..." : clean;
      recapCard = `⏪ Previously (S${season}E${episode - 1}): ${shortRecap}`;
    }
  }

  // 6. Character First-Mention Cards
  const characters = top5Actors.map((actor, idx) => {
    const works = getNotableWorks(actor.name, idx);
    const workSuffix = works.length > 0 ? ` (${works.join(", ")})` : "";
    const card = actor.character
      ? `👤 ${actor.character}, played by ${actor.name}${workSuffix}`
      : `🎭 ${actor.name}${workSuffix}`;
    return {
      actor: actor.name,
      character: actor.character,
      tokens: extractCharacterTokens(actor.character),
      card,
    };
  });

  // 7. Crew Cards (Director, Composer, Cinematographer)
  const crewCards = [];
  if (directorName) {
    const w = getNotableWorks(directorName);
    crewCards.push(`🎥 Directed by ${directorName}${w.length ? ` (${w.join(", ")})` : ""}`);
  }
  if (composerName) {
    const w = getNotableWorks(composerName);
    crewCards.push(`🎵 Music by ${composerName}${w.length ? ` (${w.join(", ")})` : ""}`);
  }
  if (cinematographerName) {
    const w = getNotableWorks(cinematographerName);
    crewCards.push(
      `📷 Cinematography by ${cinematographerName}${w.length ? ` (${w.join(", ")})` : ""}`
    );
  }

  // 8. Budget, Box Office & ROI Card
  let financeCard = "";
  const bStr = formatMoney(wdCore.budget);
  const boStr = formatMoney(wdCore.boxOffice);
  if (bStr && boStr) {
    const roi = (Number(wdCore.boxOffice) / Number(wdCore.budget)).toFixed(1);
    financeCard = `💰 Budget ${bStr} · Box office ${boStr} (${roi}×)`;
  } else if (bStr) {
    financeCard = `💰 Production budget: ${bStr}`;
  } else if (boStr) {
    financeCard = `💰 Box office: ${boStr}`;
  }

  // 9. Source Material, Franchise & Filming Locations Card
  let detailsFactCard = "";
  const detailBits = [];
  if (wdCore.basedOn) {
    detailBits.push(
      `📚 Based on ${wdCore.basedOn}${wdCore.basedOnAuthor ? ` by ${wdCore.basedOnAuthor}` : ""}`
    );
  }
  if (wdCore.seriesName) {
    detailBits.push(`🧩 Part of ${wdCore.seriesName}`);
  }
  if (wdCore.locations.length > 0) {
    detailBits.push(`📍 Filmed in ${wdCore.locations.slice(0, 2).join(", ")}`);
  }
  if (detailBits.length > 0) {
    const joined = detailBits.join(" • ");
    detailsFactCard = joined.length > 135 ? joined.slice(0, 132) + "..." : joined;
  }

  // 10. Oscar Counts & Multi-Source Ratings Card
  let awardsCard = "";
  const awardBits = [];
  if (wdOscars.oscarWins > 0) {
    const total = Math.max(wdOscars.oscarWins, wdOscars.oscarNoms);
    if (total > wdOscars.oscarWins) {
      awardBits.push(`🏆 Won ${wdOscars.oscarWins} of ${total} Oscar nominations`);
    } else {
      awardBits.push(`🏆 Won ${wdOscars.oscarWins} ${wdOscars.oscarWins === 1 ? "Oscar" : "Oscars"}`);
    }
  } else if (wdOscars.oscarNoms > 0) {
    awardBits.push(
      `🏆 Nominated for ${wdOscars.oscarNoms} ${wdOscars.oscarNoms === 1 ? "Oscar" : "Oscars"}`
    );
  } else if (wdOscars.otherAwards.length > 0) {
    awardBits.push(`🏆 Won ${wdOscars.otherAwards.slice(0, 2).join(", ")}`);
  } else if (meta?.awards && !/^n\/a$/i.test(meta.awards.trim())) {
    awardBits.push(`🏆 ${meta.awards.trim()}`);
  }

  if (omdbData && omdbData.Response === "True") {
    const scoreParts = [];
    if (meta?.imdbRating) scoreParts.push(`IMDb ${meta.imdbRating}`);
    const rt = (omdbData.Ratings || []).find((r) => r.Source === "Rotten Tomatoes");
    if (rt?.Value) scoreParts.push(`RT ${rt.Value}`);
    if (omdbData.Metascore && omdbData.Metascore !== "N/A") {
      scoreParts.push(`Metacritic ${omdbData.Metascore}/100`);
    }
    if (scoreParts.length > 1) awardBits.push(`⭐ ${scoreParts.join(" · ")}`);
  }
  if (awardBits.length > 0) {
    awardsCard = awardBits.join("\n");
  }

  // 11. Outro Soundtrack & Theme Card
  let soundtrackCard = "";
  const soundBits = [];
  if (wdCore.theme) soundBits.push(`Theme: "${wdCore.theme}"`);
  if (wdCore.soundtrack) soundBits.push(`Soundtrack: ${wdCore.soundtrack}`);
  if (composerName) soundBits.push(`Score: ${composerName}`);
  if (soundBits.length > 0) {
    soundtrackCard = `🎶 ${soundBits.join(" · ")}`;
  }

  // 12. Outro Remaining Seasons & Episodes Card
  let remainingCard = "";
  if (type === "series" && season >= 1 && episode >= 1) {
    let episodeList = Array.isArray(tvEpisodes)
      ? tvEpisodes
          .filter((e) => Number(e.season) >= 1 && Number(e.number) >= 1)
          .map((e) => ({ season: Number(e.season), number: Number(e.number) }))
      : [];

    if (episodeList.length === 0 && Array.isArray(meta?.videos)) {
      episodeList = meta.videos
        .filter((v) => Number(v.season) >= 1 && Number(v.episode || v.number) >= 1)
        .map((v) => ({
          season: Number(v.season),
          number: Number(v.episode || v.number),
        }));
    }

    if (episodeList.length > 0) {
      const remainingEps = episodeList.filter(
        (e) => e.season > season || (e.season === season && e.number > episode)
      );
      const currentSeasonLeft = episodeList.filter(
        (e) => e.season === season && e.number > episode
      ).length;
      const futureSeasons = new Set(
        episodeList.filter((e) => e.season > season).map((e) => e.season)
      );

      const seasonsLeft = futureSeasons.size;
      const episodesLeft = remainingEps.length;
      const sWord = seasonsLeft === 1 ? "season" : "seasons";
      const eWord = episodesLeft === 1 ? "episode" : "episodes";

      if (episodesLeft === 0) {
        const statusNote =
          tvShow?.status === "Ended"
            ? "Series Finale • Show Ended"
            : tvShow?.status === "Running"
            ? "All Aired Episodes Watched • Show Ongoing"
            : "All Listed Episodes Watched";
        remainingCard = `🏁 0 seasons and 0 episodes left (${statusNote})`;
      } else if (seasonsLeft > 0) {
        remainingCard = `📺 Remaining: ${seasonsLeft} ${sWord} and ${episodesLeft} ${eWord} left (${currentSeasonLeft} left in S${season})`;
      } else {
        remainingCard = `📺 Remaining: 0 seasons and ${episodesLeft} ${eWord} left (Final season)`;
      }
    }
  }

  return {
    infoCard,
    introCastCard,
    startFactCard,
    statusCard,
    recapCard,
    characters,
    crewCards,
    financeCard,
    detailsFactCard,
    awardsCard,
    wikiTriviaCards,
    soundtrackCard,
    remainingCard,
  };
}

function extractCharacterTokens(characterName) {
  if (!characterName) return [];
  const primary = characterName.split("/")[0].replace(/\([^)]*\)/g, "").trim();
  const stopWords = new Set([
    "the", "man", "woman", "boy", "girl", "old", "young", "little", "big",
    "doctor", "agent", "officer", "detective", "captain", "chief", "king", "queen",
    "mr", "mrs", "ms", "dr", "sgt", "lt", "col", "gen", "prof", "sir", "lady",
    "voice", "narrator", "self", "himself", "herself", "will", "may", "june", "grace", "hope",
  ]);
  const tokens = [];
  if (primary.length >= 4) tokens.push(primary);

  const parts = primary
    .replace(/[^a-zA-Z0-9\s'-]/g, "")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stopWords.has(w.toLowerCase()));

  for (const p of parts) {
    if (!tokens.includes(p)) tokens.push(p);
  }
  return tokens.slice(0, 3);
}

async function getTop5ActorsBase(type, tvMazeShowId, meta) {
  let actors = [];

  if (type === "series" && tvMazeShowId) {
    const castData = await fetchJson(`https://api.tvmaze.com/shows/${tvMazeShowId}/cast`);
    if (Array.isArray(castData) && castData.length > 0) {
      const seen = new Set();
      for (const entry of castData) {
        const name = entry?.person?.name;
        if (!name || seen.has(name)) continue;
        seen.add(name);
        actors.push({
          name,
          tvmazePersonId: entry.person.id,
          character: entry.character?.name || "",
        });
        if (actors.length >= 5) break;
      }
    }
  }

  if (actors.length === 0 && Array.isArray(meta?.cast)) {
    actors = meta.cast.slice(0, 5).map((name) => ({
      name,
      tvmazePersonId: null,
      character: "",
    }));
  }

  return actors;
}

// ---------------- LIGHTWEIGHT WIKIDATA & WIKIPEDIA HELPERS ----------------

async function fetchWikidataTitleCore(imdbId) {
  const out = {
    startDate: "",
    budget: 0,
    boxOffice: 0,
    locations: [],
    basedOn: "",
    basedOnAuthor: "",
    seriesName: "",
    director: "",
    composer: "",
    cinematographer: "",
    theme: "",
    soundtrack: "",
    enwikiTitle: "",
  };

  try {
    const sparql = `SELECT ?startDate ?pubDate ?budget ?boxOffice ?locLabel ?basedOnLabel ?authorLabel ?seriesLabel ?dirLabel ?compLabel ?cinLabel ?themeLabel ?stLabel ?article WHERE {
      ?item wdt:P345 "${imdbId}".
      OPTIONAL { ?item wdt:P580 ?startDate. }
      OPTIONAL { ?item wdt:P577 ?pubDate. }
      OPTIONAL { ?item wdt:P2130 ?budget. }
      OPTIONAL { ?item wdt:P2142 ?boxOffice. }
      OPTIONAL { ?item wdt:P915 ?loc. }
      OPTIONAL { ?item wdt:P144 ?basedOn. OPTIONAL { ?basedOn wdt:P50 ?author. } }
      OPTIONAL { ?item wdt:P179 ?series. }
      OPTIONAL { ?item wdt:P57 ?dir. }
      OPTIONAL { ?item wdt:P86 ?comp. }
      OPTIONAL { ?item wdt:P344 ?cin. }
      OPTIONAL { ?item wdt:P942 ?theme. }
      OPTIONAL { ?item wdt:P406 ?st. }
      OPTIONAL { ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    } LIMIT 12`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.0 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(3500),
      }
    );
    if (!res.ok) return out;
    const data = await res.json();
    const rows = data.results?.bindings || [];

    const cleanVal = (obj) => {
      const v = obj?.value || "";
      return v && !/^Q\d+$/.test(v) ? v : "";
    };

    for (const r of rows) {
      if (!out.startDate && r.startDate?.value) out.startDate = r.startDate.value;
      if (!out.startDate && r.pubDate?.value) out.startDate = r.pubDate.value;
      if (!out.budget && r.budget?.value) out.budget = Number(r.budget.value) || 0;
      if (!out.boxOffice && r.boxOffice?.value) out.boxOffice = Number(r.boxOffice.value) || 0;

      const loc = cleanVal(r.locLabel);
      if (loc && !out.locations.includes(loc)) out.locations.push(loc);

      if (!out.basedOn) out.basedOn = cleanVal(r.basedOnLabel);
      if (!out.basedOnAuthor) out.basedOnAuthor = cleanVal(r.authorLabel);
      if (!out.seriesName) out.seriesName = cleanVal(r.seriesLabel);
      if (!out.director) out.director = cleanVal(r.dirLabel);
      if (!out.composer) out.composer = cleanVal(r.compLabel);
      if (!out.cinematographer) out.cinematographer = cleanVal(r.cinLabel);
      if (!out.theme) out.theme = cleanVal(r.themeLabel);
      if (!out.soundtrack) out.soundtrack = cleanVal(r.stLabel);

      if (!out.enwikiTitle && r.article?.value) {
        const slug = r.article.value.split("/wiki/")[1];
        if (slug) out.enwikiTitle = decodeURIComponent(slug).replace(/_/g, " ");
      }
    }
  } catch {}

  return out;
}

async function fetchWikidataOscars(imdbId) {
  const out = { oscarWins: 0, oscarNoms: 0, otherAwards: [] };
  try {
    const sparql = `SELECT ?awardLabel ?nomLabel WHERE {
      ?item wdt:P345 "${imdbId}".
      { ?item wdt:P166 ?award. } UNION { ?item wdt:P1411 ?nom. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    } LIMIT 50`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.0 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!res.ok) return out;
    const data = await res.json();
    const rows = data.results?.bindings || [];

    const winSet = new Set();
    const nomSet = new Set();
    const otherSet = new Set();

    for (const r of rows) {
      const w = r.awardLabel?.value || "";
      const n = r.nomLabel?.value || "";
      if (w && !/^Q\d+$/.test(w)) {
        if (/academy award|oscar/i.test(w)) winSet.add(w);
        else otherSet.add(w);
      }
      if (n && !/^Q\d+$/.test(n)) {
        if (/academy award|oscar/i.test(n)) nomSet.add(n);
      }
    }

    out.oscarWins = winSet.size;
    out.oscarNoms = nomSet.size;
    out.otherAwards = Array.from(otherSet);
  } catch {}
  return out;
}

async function fetchPeopleWorksBatch(names) {
  const map = new Map();
  const uniqueNames = Array.from(new Set(names.filter(Boolean)));
  if (uniqueNames.length === 0) return map;

  try {
    const values = uniqueNames.map((n) => `"${n.replace(/["\\]/g, "")}"@en`).join(" ");
    const sparql = `SELECT ?name ?workLabel WHERE {
      VALUES ?name { ${values} }
      ?person rdfs:label ?name;
              wdt:P31 wd:Q5;
              wdt:P800 ?work.
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    } LIMIT 60`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.0 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(3500),
      }
    );
    if (!res.ok) return map;
    const data = await res.json();
    for (const r of data.results?.bindings || []) {
      const person = r.name?.value;
      const work = r.workLabel?.value;
      if (!person || !work || /^Q\d+$/.test(work)) continue;
      const k = person.toLowerCase();
      if (!map.has(k)) map.set(k, []);
      const list = map.get(k);
      if (!list.includes(work)) list.push(work);
    }
  } catch {}

  return map;
}

async function fetchWikipediaProductionTrivia(knownTitle, fallbackTitle, yearStr, type) {
  try {
    let pageTitle = knownTitle;
    if (!pageTitle && fallbackTitle) {
      const suffix = type === "series" ? "TV series" : `${yearStr} film`;
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        `${fallbackTitle} ${suffix}`
      )}&srlimit=1&format=json`;
      const sData = await fetchJson(searchUrl);
      pageTitle = sData?.query?.search?.[0]?.title || "";
    }
    if (!pageTitle) return [];

    // 1. Get section list
    const secUrl = `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(
      pageTitle
    )}&prop=sections&format=json`;
    const secData = await fetchJson(secUrl);
    const sections = secData?.parse?.sections || [];

    const prodSection =
      sections.find((s) => /^production$/i.test(s.line)) ||
      sections.find((s) => /filming|development|production/i.test(s.line));
    if (!prodSection?.index) return [];

    // 2. Fetch just that single Production section HTML
    const textUrl = `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(
      pageTitle
    )}&section=${prodSection.index}&prop=text&format=json`;
    const textData = await fetchJson(textUrl);
    const rawHtml = textData?.parse?.text?.["*"] || "";
    if (!rawHtml) return [];

    // Strip citations [1], style/script blocks, and HTML tags
    const plain = rawHtml
      .replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/&ndash;|&mdash;/g, "–")
      .replace(/\s+/g, " ")
      .trim();

    const sentences = plain.split(/(?<=[.!?])\s+/);
    const btsRegex = /\b(filmed|shot|shooting|cast|casting|director|directed|effects|cgi|practical|improvised|score|composed|script|screenplay|studio|location|camera|budget|inspired)\b/i;
    const spoilerRegex = /\b(grossed|review aggregator|rotten tomatoes|metacritic|ending|dies|killed|twist|reveal)\b/i;

    const picked = [];
    for (const s of sentences) {
      const clean = s.trim();
      if (clean.length < 55 || clean.length > 155) continue;
      if (!btsRegex.test(clean) || spoilerRegex.test(clean)) continue;
      if (/^(however|meanwhile|in addition|furthermore|according to|on the other hand),/i.test(clean)) {
        continue;
      }
      picked.push(`🎬 ${clean}`);
      if (picked.length >= 4) break;
    }

    return picked;
  } catch {
    return [];
  }
}

async function fetchJson(url) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "DetailSubsWorker/2.0 (Stremio Addon)" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ---------------- CONFIGURATION UI (DETAILSUBS LOGO THEME) ----------------

function getConfigHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>DetailSubs — Config</title>
<style>
  :root {
    --bg-top: #0c58d3;
    --bg-bottom: #05163b;
    --card: #0b1938;
    --input-bg: #071026;
    --cyan: #38bdf8;
    --purple: #a855f7;
    --gold: #facc15;
    --text: #ffffff;
    --muted: #b6c8eb;
    --border: rgba(56, 189, 248, 0.32);
  }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body {
    background: radial-gradient(circle at top, var(--bg-top) 0%, #082d7a 48%, var(--bg-bottom) 100%);
    color: var(--text);
    margin: 0;
    padding: 24px 16px;
    min-height: 100vh;
    display: flex;
    justify-content: center;
  }
  .wrap {
    width: 100%;
    max-width: 530px;
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: 20px;
    padding: 24px;
    box-shadow: 0 18px 48px rgba(2, 8, 26, 0.7), 0 0 24px rgba(56, 189, 248, 0.16);
  }
  .brand { display: flex; align-items: center; gap: 14px; margin-bottom: 12px; }
  .brand img {
    width: 60px;
    height: 60px;
    border-radius: 14px;
    object-fit: cover;
    border: 2px solid var(--gold);
    background: var(--input-bg);
    box-shadow: 0 4px 14px rgba(250, 204, 21, 0.25);
  }
  h1 { margin: 0 0 2px; font-size: 1.75rem; font-weight: 900; letter-spacing: -0.02em; }
  h1 span { color: var(--cyan); font-style: italic; }
  .sub { color: var(--muted); font-size: 0.85rem; }
  .slider-bar {
    height: 6px;
    border-radius: 999px;
    background: linear-gradient(90deg, var(--purple) 0%, var(--purple) 48%, #1e335e 48%, #1e335e 100%);
    position: relative;
    margin: 14px 0 18px;
    border: 1px solid rgba(255,255,255,0.12);
  }
  .slider-bar::after {
    content: "";
    position: absolute;
    left: 46%;
    top: -4px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 0 8px var(--cyan);
  }
  .section {
    font-size: 0.76rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: var(--cyan);
    margin: 20px 0 8px;
    text-transform: uppercase;
  }
  .section.bts { color: #d8b4fe; }
  .section.exc { color: var(--gold); }
  label.field { display: block; margin-bottom: 12px; font-size: 0.86rem; color: var(--muted); font-weight: 600; }
  input[type="text"], input[type="password"], select {
    width: 100%;
    margin-top: 6px;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--input-bg);
    color: var(--text);
    font-size: 0.94rem;
    outline: none;
  }
  input:focus, select:focus { border-color: var(--gold); }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .chk { display: flex; align-items: center; gap: 10px; padding: 6px 0; cursor: pointer; font-size: 0.92rem; color: #eef4ff; }
  .chk input { width: 18px; height: 18px; accent-color: var(--purple); cursor: pointer; }
  .preview {
    background: var(--input-bg);
    border: 1px solid rgba(168, 85, 247, 0.45);
    border-radius: 12px;
    padding: 13px;
    text-align: center;
    margin: 14px 0;
    font-size: 0.84rem;
    line-height: 1.55;
    color: #e2ecff;
  }
  .btn {
    width: 100%;
    padding: 13px;
    border: none;
    border-radius: 12px;
    font-size: 1rem;
    font-weight: 800;
    cursor: pointer;
    margin-top: 10px;
    transition: transform 0.1s ease;
  }
  .btn:active { transform: scale(0.99); }
  .btn-primary {
    background: var(--gold);
    color: #071026;
    box-shadow: 0 6px 20px rgba(250, 204, 21, 0.3);
  }
  .btn-secondary {
    background: #132856;
    color: var(--text);
    border: 1px solid var(--cyan);
  }
  .hint { font-size: 0.76rem; color: var(--muted); margin-top: 4px; }
  a { color: var(--gold); text-decoration: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <img src="${ADDON_LOGO_URL}" alt="DetailSubs Logo" onerror="this.style.display='none'" />
    <div>
      <h1>Detail<span>Subs</span></h1>
      <div class="sub">Smart Character Triggers • Oscars & ROI • BTS Trivia</div>
    </div>
  </div>
  <div class="slider-bar"></div>

  <label class="field">Addon Name
    <input type="text" id="name" value="DetailSubs" placeholder="DetailSubs" />
  </label>

  <div class="row">
    <label class="field">Wyzie Key (Optional)
      <input type="password" id="wyzieKey" placeholder="1,000/day free" />
      <div class="hint"><a href="https://sub.wyzie.io/redeem" target="_blank">Get free Wyzie key</a></div>
    </label>
    <label class="field">SubDL Key (Optional)
      <input type="password" id="subdlKey" placeholder="2,000/day free" />
      <div class="hint"><a href="https://subdl.com" target="_blank">Get free SubDL key</a></div>
    </label>
  </div>

  <div class="row">
    <label class="field">Language
      <select id="lang">
        <option value="en">English</option>
        <option value="te">Telugu</option>
        <option value="hi">Hindi</option>
        <option value="ta">Tamil</option>
        <option value="es">Spanish</option>
        <option value="fr">French</option>
      </select>
    </label>
    <label class="field">Max Subtitles
      <select id="limit">
        <option value="5">5 Max</option>
        <option value="10">10 Max</option>
        <option value="15" selected>15 Max</option>
        <option value="20">20 Max</option>
      </select>
    </label>
  </div>

  <div class="row">
    <label class="field">SDH Preference
      <select id="sdh">
        <option value="prioritize" selected>Prioritize SDH</option>
        <option value="only">Only SDH</option>
        <option value="exclude">Exclude SDH</option>
      </select>
    </label>
    <label class="field">OMDb Key (Optional)
      <input type="password" id="omdbKey" placeholder="For RT & Metacritic" />
      <div class="hint"><a href="https://www.omdbapi.com/apikey.aspx" target="_blank">Free OMDb key</a></div>
    </label>
  </div>

  <div class="preview">
    👤 Ilsa Lund, played by Ingrid Bergman (Notorious, Spellbound)<br/>
    💰 Budget $160M · Box office $836.8M (5.2×)<br/>
    🏆 Won 4 of 8 Oscar nominations
  </div>

  <div class="section">Opening & Ending Cards</div>
  <label class="chk"><input type="checkbox" id="incInfo" checked /> Opening Info Card (Title, Year, IMDb Rating, Runtime)</label>
  <label class="chk"><input type="checkbox" id="incIntroCast" checked /> Opening Top 5 Cast List</label>
  <label class="chk"><input type="checkbox" id="incStatus" checked /> Show Status (Running / Ended / Cancelled)</label>
  <label class="chk"><input type="checkbox" id="incRecap" checked /> Previous Episode Recap</label>
  <label class="chk"><input type="checkbox" id="incSoundtrack" checked /> End-Credits Soundtrack, Theme & Score</label>
  <label class="chk"><input type="checkbox" id="incRemaining" checked /> Remaining Seasons & Episodes (at episode end)</label>

  <div class="section bts">Smart Gap Trivia & Cast Triggers (35s+ Spaced)</div>
  <label class="chk"><input type="checkbox" id="incCharMention" checked /> First-Mention Character & Actor Trivia (with known projects)</label>
  <label class="chk"><input type="checkbox" id="incCrew" checked /> Director, Composer & Cinematographer Credits</label>
  <label class="chk"><input type="checkbox" id="incFacts" checked /> Budget, Box Office ROI, Source Book & Filming Locations</label>
  <label class="chk"><input type="checkbox" id="incAwards" checked /> Oscar Wins / Nominations & Critic Scores</label>
  <label class="chk"><input type="checkbox" id="incWikiTrivia" checked /> Wikipedia Behind-the-Scenes Production Trivia</label>
  <label class="chk"><input type="checkbox" id="incSongs" checked /> Highlight Music Cues (🎵 at timestamp)</label>

  <div class="section exc">Exclude / Clean</div>
  <label class="chk"><input type="checkbox" id="excAds" checked /> Advertising & Watermarks</label>
  <label class="chk"><input type="checkbox" id="excWeird" checked /> Strange Characters & HTML Tags</label>
  <label class="chk"><input type="checkbox" id="excLyrics" /> Song Lyrics</label>

  <button class="btn btn-primary" onclick="install()">Install DetailSubs in Stremio</button>
  <button class="btn btn-secondary" onclick="copyUrl()">Copy Manifest URL</button>
</div>

<script>
  var ORIGIN = "${origin}";
  function buildUrl(protocol) {
    var cfg = {
      name: document.getElementById("name").value.trim() || "DetailSubs",
      wyzieKey: document.getElementById("wyzieKey").value.trim(),
      subdlKey: document.getElementById("subdlKey").value.trim(),
      omdbKey: document.getElementById("omdbKey").value.trim(),
      lang: document.getElementById("lang").value,
      sdh: document.getElementById("sdh").value,
      limit: Number(document.getElementById("limit").value),
      incInfo: document.getElementById("incInfo").checked,
      incIntroCast: document.getElementById("incIntroCast").checked,
      incCharMention: document.getElementById("incCharMention").checked,
      incCrew: document.getElementById("incCrew").checked,
      incFacts: document.getElementById("incFacts").checked,
      incAwards: document.getElementById("incAwards").checked,
      incWikiTrivia: document.getElementById("incWikiTrivia").checked,
      incSoundtrack: document.getElementById("incSoundtrack").checked,
      incStatus: document.getElementById("incStatus").checked,
      incRecap: document.getElementById("incRecap").checked,
      incRemaining: document.getElementById("incRemaining").checked,
      incSongs: document.getElementById("incSongs").checked,
      excAds: document.getElementById("excAds").checked,
      excWeird: document.getElementById("excWeird").checked,
      excLyrics: document.getElementById("excLyrics").checked
    };
    var encoded = btoa(JSON.stringify(cfg)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
    var host = ORIGIN.replace(/^https?:\\/\\//, "");
    return protocol + "://" + host + "/" + encoded + "/manifest.json";
  }
  function install() { window.location.href = buildUrl("stremio"); }
  function copyUrl() {
    navigator.clipboard.writeText(buildUrl("https")).then(function() {
      alert("Manifest URL copied! Paste it into Stremio Addons.");
    });
  }
</script>
</body>
</html>`;
}
