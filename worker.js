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
        version: "2.5.0",
        name: cfg.name || "DetailSubs",
        description: `DetailSubs (${cfg.lang.toUpperCase()}): IntroDB skip hints, language-verified subs, uncut recaps, deep episode & movie BTS trivia, Emmys/Oscars & remaining episodes.`,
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

    // 5. Subtitle Proxy & Smart SRT Injector Endpoint
    if (route === "sub" || route === "sub.vtt") {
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
    density: "rich", // rich | balanced | light | off
    incIntroSkip: true,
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

// ---------------- SUBTITLE SOURCE CANDIDATES & FETCHING ----------------

async function gatherRawSubtitleCandidates(type, rawId, cfg) {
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

  return results;
}

async function fetchSubtitles(type, rawId, cfg, origin, configStr) {
  const results = await gatherRawSubtitleCandidates(type, rawId, cfg);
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

// ---------------- SUBTITLE FETCH, DECOMPRESS & LANGUAGE VERIFICATION ----------------

async function fetchSubtitleText(subUrl) {
  try {
    const res = await fetch(subUrl, {
      headers: { "User-Agent": "Mozilla/5.0 Stremio-DetailSubs/2.5" },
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

function isSubtitleTextInTargetLang(srtText, targetLang) {
  if (!srtText || srtText.length < 80) return false;

  // Extract a sample of spoken dialogue lines
  const sample = srtText
    .split("\n")
    .filter((l) => l && !l.includes("-->") && !/^\d+$/.test(l.trim()))
    .slice(0, 70)
    .join(" ")
    .replace(/<[^>]+>/g, " ")
    .toLowerCase();

  if (sample.length < 40) return true;

  if (targetLang === "en") {
    const words = sample.match(/[a-zà-ÿ']+/g) || [];
    if (words.length < 12) return true;

    const enStop = new Set([
      "the", "and", "you", "that", "what", "have", "with", "this", "for",
      "are", "not", "just", "don't", "it's", "i'm", "we", "they", "know", "like",
    ]);
    const foreignStop = new Set([
      // French
      "les", "des", "est", "pas", "que", "pour", "dans", "une", "vous", "nous", "c'est", "qu'il", "mais", "avec", "tout", "faire",
      // Spanish / Portuguese
      "los", "las", "por", "para", "una", "con", "pero", "está", "qué", "cómo", "não", "você", "isso",
      // German / Italian
      "nicht", "und", "ich", "das", "sie", "wir", "che", "non", "sono", "per", "questo",
    ]);

    let enHits = 0;
    let foreignHits = 0;
    for (const w of words) {
      if (enStop.has(w)) enHits++;
      if (foreignStop.has(w)) foreignHits++;
    }

    // Reject if foreign stopwords clearly outweigh English stopwords
    if (foreignHits >= 4 && foreignHits > enHits * 1.4) {
      return false;
    }
  }

  return true;
}

async function fetchVerifiedSubtitleText(subUrl, type, rawId, cfg) {
  const primaryText = await fetchSubtitleText(subUrl);
  if (primaryText && isSubtitleTextInTargetLang(primaryText, cfg.lang)) {
    return primaryText;
  }

  // Primary track was missing or mislabeled in another language (e.g., French tagged as English):
  // Automatically fall back to another verified track for the same title!
  if (type && rawId) {
    const candidates = await gatherRawSubtitleCandidates(type, rawId, cfg);
    for (const cand of candidates.slice(0, 6)) {
      if (cand.url === subUrl) continue;
      const altText = await fetchSubtitleText(cand.url);
      if (altText && isSubtitleTextInTargetLang(altText, cfg.lang)) {
        return altText;
      }
    }
  }

  return primaryText;
}

// ---------------- CACHED METADATA LOADER ----------------

async function getCachedMetaBundle(type, rawId, cfg, ctx) {
  const cacheKeyUrl = `https://detailsubs.cache/meta/v7/${type}/${encodeURIComponent(rawId)}?omdb=${cfg.omdbKey ? "1" : "0"}`;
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

// ---------------- INTRODB + SMART INTRO GAP DETECTOR ----------------

async function fetchIntroDbSegment(imdbId, season, episode) {
  if (!imdbId || !season || !episode) return null;
  const urls = [
    `https://api.introdb.app/intro?imdb_id=${encodeURIComponent(imdbId)}&season=${season}&episode=${episode}`,
    `https://api.introdb.app/segments?imdb_id=${encodeURIComponent(imdbId)}&season=${season}&episode=${episode}`,
    `https://api.introdb.app/intro?imdb=${encodeURIComponent(imdbId)}&season=${season}&episode=${episode}`,
  ];

  for (const endpoint of urls) {
    try {
      const res = await fetch(endpoint, {
        headers: { "User-Agent": "DetailSubsWorker/2.5 (Stremio Addon)" },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const parsed = parseIntroDbPayload(data);
      if (parsed) return parsed;
    } catch {}
  }
  return null;
}

function parseIntroDbPayload(data) {
  if (!data) return null;
  const item = Array.isArray(data) ? data[0] : data.intro || data;
  if (!item || typeof item !== "object") return null;

  let start = null;
  let end = null;

  if (item.start_sec != null && item.end_sec != null) {
    start = Number(item.start_sec);
    end = Number(item.end_sec);
  } else if (item.start_ms != null && item.end_ms != null) {
    start = Number(item.start_ms) / 1000;
    end = Number(item.end_ms) / 1000;
  } else if (item.start != null && item.end != null) {
    start = Number(item.start);
    end = Number(item.end);
    if (start > 1000 || end > 1000) {
      start /= 1000;
      end /= 1000;
    }
  }

  if (start == null || end == null || Number.isNaN(start) || Number.isNaN(end)) return null;
  if (start < 0 || end <= start + 3 || end > 1200) return null;

  return { startSec: start, endSec: end };
}

// Fallback when IntroDB lacks an episode: detects theme-song / title-sequence window in the first 4.5 mins
function detectFallbackIntroSegment(parsedCues) {
  if (!parsedCues || parsedCues.length < 2) return null;

  // Consider spoken dialogue cues (ignore pure ♪ theme music cues)
  const spoken = parsedCues.filter((c) => !/^[♪♫\s()\[\]-]+$/.test(c.body));
  if (spoken.length < 2) return null;

  // Case A: Episode starts directly with a theme song before first spoken dialogue (10s - 95s)
  if (spoken[0].startSec >= 10 && spoken[0].startSec <= 95) {
    return { startSec: 0.5, endSec: spoken[0].startSec };
  }

  // Case B: Cold open followed by a theme song / title sequence gap (10s - 95s) within first 4.5 mins
  for (let i = 0; i < spoken.length - 1; i++) {
    const gapStart = spoken[i].endSec;
    const gapEnd = spoken[i + 1].startSec;
    if (gapStart > 260) break;
    const dur = gapEnd - gapStart;
    if (dur >= 10 && dur <= 95) {
      return { startSec: gapStart, endSec: gapEnd };
    }
  }

  return null;
}

function formatSkipTimestamp(sec) {
  const totalSec = Math.round(sec);
  const hrs = Math.floor(totalSec / 3600);
  const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mins}:${secs}` : `${mins}:${secs}`;
}

// ---------------- SUBTITLE PROCESSING & SMART GAP INJECTION ----------------

async function processSubtitle(subUrl, type, rawId, cfg, ctx) {
  const [subRes, rawMeta] = await Promise.all([
    fetchVerifiedSubtitleText(subUrl, type, rawId, cfg),
    cfg.density === "off" && !cfg.incIntroSkip
      ? Promise.resolve(null)
      : getCachedMetaBundle(type, rawId, cfg, ctx),
  ]);

  if (!subRes) {
    return "1\n00:00:01,000 --> 00:00:05,000\nSubtitle failed to load.\n";
  }

  let text = subRes.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/^WEBVTT[^\n]*\n+/, "");
  const blocks = text.split(/\n{2,}/).filter((b) => b.includes("-->"));

  const adRegex = /(opensubtitles|subscene|yify|addic7ed|subdl|synced\s*(and|&)?\s*corrected|www\.|https?:\/\/|advertise your product|support us and become vip)/i;

  const parsedCues = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;

    const rawTiming = lines[timeIdx];
    const [rawStartPart, rawEndPart] = rawTiming.split("-->").map((s) => s.trim().split(" ")[0]);
    const startSec = timeStrToSec(rawStartPart);
    const endSec = timeStrToSec(rawEndPart);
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
    parsedCues.push({ startSec, endSec, body });
  }

  parsedCues.sort((a, b) => a.startSec - b.startSec);

  const finalCues = parsedCues.map((c) => ({
    startSec: c.startSec,
    endSec: c.endSec,
    body: c.body,
  }));

  if (!rawMeta) {
    return formatSrt(finalCues);
  }

  // Occupied intervals: all dialogue cues + Intro blackout window
  const occupied = parsedCues.map((c) => ({ start: c.startSec, end: c.endSec }));

  // Use IntroDB segment if found, otherwise fallback intro detector for TV series
  const introSeg =
    rawMeta.intro || (type === "series" ? detectFallbackIntroSegment(parsedCues) : null);

  if (introSeg) {
    // 1. Place minimal Emoji Skip Hint at start of intro
    if (cfg.incIntroSkip) {
      const skipStart = Math.max(0.4, introSeg.startSec + 0.3);
      const skipEnd = Math.min(introSeg.endSec - 0.3, skipStart + 4.5);
      if (skipEnd - skipStart >= 1.6) {
        const hitsDialogue = parsedCues.some(
          (c) => skipEnd + 0.2 > c.startSec && skipStart - 0.2 < c.endSec
        );
        if (!hitsDialogue) {
          finalCues.push({
            startSec: skipStart,
            endSec: skipEnd,
            body: `⏭️ ${formatSkipTimestamp(introSeg.endSec)}`,
          });
        }
      }
    }

    // 2. Black out the ENTIRE intro window so NO info/trivia cards ever play during the intro!
    occupied.push({
      start: Math.max(0, introSeg.startSec - 0.5),
      end: introSeg.endSec + 0.8,
    });
  }

  if (cfg.density === "off") {
    finalCues.sort((a, b) => a.startSec - b.startSec);
    return formatSrt(finalCues);
  }

  const canPlace = (start, end, pad = 0.25) => {
    if (start < 0.35 || end - start < 1.6) return false;
    for (const iv of occupied) {
      if (end + pad > iv.start && start - pad < iv.end) return false;
    }
    return true;
  };

  const reserve = (start, end, body) => {
    occupied.push({ start, end });
    finalCues.push({
      startSec: start,
      endSec: end,
      body: wrapCardText(body),
    });
  };

  const buildSilentGaps = () => {
    const sorted = [...occupied].sort((a, b) => a.start - b.start);
    const gaps = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      const gapStart = sorted[i].end;
      const gapEnd = sorted[i + 1].start;
      if (gapEnd - gapStart >= 2.0) {
        gaps.push({ gapStart, gapEnd, duration: gapEnd - gapStart });
      }
    }
    return gaps;
  };

  // Build Intro & Recap Cards (kept concise so they fit easily right after the intro!)
  const introQueue = [];
  if (cfg.incInfo && rawMeta.infoCard) {
    introQueue.push({ text: rawMeta.infoCard, minDur: 2.8, maxDur: 4.5 });
  }
  if (cfg.incInfo && rawMeta.episodeInfoCard) {
    introQueue.push({ text: rawMeta.episodeInfoCard, minDur: 2.8, maxDur: 4.5 });
  }
  if (cfg.incRecap && Array.isArray(rawMeta.recapChunks) && rawMeta.recapChunks.length > 0) {
    for (const chunk of rawMeta.recapChunks) {
      const readSec = Math.max(3.1, Math.min(5.2, Math.ceil(chunk.length / 18)));
      introQueue.push({ text: chunk, minDur: readSec, maxDur: readSec + 1.0, isRecap: true });
    }
  }
  if (cfg.incIntroCast && rawMeta.introCastCard) {
    introQueue.push({ text: rawMeta.introCastCard, minDur: 2.8, maxDur: 4.4 });
  }
  if (cfg.incFacts && rawMeta.startFactCard) {
    introQueue.push({ text: rawMeta.startFactCard, minDur: 2.8, maxDur: 4.4 });
  }
  if (cfg.incStatus && rawMeta.statusCard) {
    introQueue.push({ text: rawMeta.statusCard, minDur: 2.6, maxDur: 4.0 });
  }

  const firstDialogueSec = parsedCues.length > 0 ? parsedCues[0].startSec : 35;
  const lastCueEndSec =
    parsedCues.length > 0 ? Math.max(...parsedCues.map((c) => c.endSec)) : 30;

  // 1A. Place opening cards that fit BEFORE first dialogue (and strictly before intro start)
  const preLimit = introSeg ? Math.min(firstDialogueSec, introSeg.startSec) : firstDialogueSec;
  let introEndSec = introSeg ? introSeg.endSec + 0.8 : 0.5;

  if (introQueue.length > 0 && preLimit >= 3.2) {
    let cursor = 0.45;
    while (introQueue.length > 0) {
      const nextItem = introQueue[0];
      const avail = preLimit - 0.5 - cursor;
      if (avail < nextItem.minDur) break;
      const dur = Math.min(nextItem.maxDur, avail);
      if (canPlace(cursor, cursor + dur, 0.25)) {
        reserve(cursor, cursor + dur, introQueue.shift().text);
        if (!introSeg) introEndSec = Math.max(introEndSec, cursor + dur);
        cursor += dur + 0.3;
      } else {
        break;
      }
    }
  }

  // 1B. Place remaining Intro & Recap cards into silent pauses AFTER the intro finishes
  if (introQueue.length > 0) {
    const gaps = buildSilentGaps();
    for (const gap of gaps) {
      if (introQueue.length === 0) break;
      if (introSeg && gap.gapEnd <= introSeg.endSec) continue;

      let cursor = Math.max(gap.gapStart + 0.28, introSeg ? introSeg.endSec + 0.8 : 0.35);
      const limitEnd = gap.gapEnd - 0.28;

      while (introQueue.length > 0) {
        const nextItem = introQueue[0];
        const avail = limitEnd - cursor;
        // Relax minDur to 2.2s if we're past minute 2 so Recap is NEVER dropped!
        const effectiveMin =
          nextItem.isRecap && cursor > 120 ? Math.min(2.2, nextItem.minDur) : nextItem.minDur;
        if (avail < effectiveMin) break;
        const dur = Math.min(nextItem.maxDur, avail);
        if (canPlace(cursor, cursor + dur, 0.25)) {
          reserve(cursor, cursor + dur, introQueue.shift().text);
          if (cursor < 240) introEndSec = Math.max(introEndSec, cursor + dur);
          cursor += dur + 0.3;
        } else {
          cursor += 0.35;
        }
      }
    }
  }

  // 2. Mid-Show Trivia, Cast & Crew Placement (Fills silent moments across the entire episode/movie!)
  const density = cfg.density || "rich";
  const totalMinutes = Math.max(15, lastCueEndSec / 60);
  const maxMidCards =
    density === "light"
      ? Math.min(12, Math.max(6, Math.floor(totalMinutes / 3.2)))
      : density === "balanced"
      ? Math.min(24, Math.max(14, Math.floor(totalMinutes / 1.6)))
      : Math.min(42, Math.max(20, Math.floor(totalMinutes * 1.1))); // "rich": ~1 card per minute of runtime

  const minCooldownSec = density === "light" ? 20 : density === "balanced" ? 12 : 7;
  const placedMidStarts = [];
  let midPlacedCount = 0;

  const isWellSpaced = (candidateStart) => {
    if (candidateStart < Math.max(4, introSeg ? introSeg.endSec + 1.0 : 3.5)) return false;
    if (candidateStart > lastCueEndSec - 5) return false;
    for (const t of placedMidStarts) {
      if (Math.abs(candidateStart - t) < minCooldownSec) return false;
    }
    return true;
  };

  const shownActors = new Set();
  const shownCards = new Set();

  // 2A. First-Mention Character Cards (1 per actor, placed in nearest silent gap after mention)
  const unmentionedCast = [];
  if (cfg.incCharMention && Array.isArray(rawMeta.characters) && parsedCues.length > 0) {
    for (const charObj of rawMeta.characters) {
      const actorKey = (charObj.actor || "").toLowerCase().trim();
      if (!actorKey || shownActors.has(actorKey)) continue;

      if (midPlacedCount >= maxMidCards) {
        unmentionedCast.push(charObj);
        continue;
      }

      const mentionSec = findFirstCharacterMention(parsedCues, charObj.tokens);
      if (mentionSec !== null) {
        const gaps = buildSilentGaps();
        const targetGap = gaps.find(
          (g) =>
            g.gapStart >= mentionSec - 0.5 &&
            g.gapStart <= mentionSec + 80 &&
            g.duration >= 2.15 &&
            isWellSpaced(g.gapStart + 0.25)
        );

        if (targetGap) {
          const s = targetGap.gapStart + 0.25;
          const e = Math.min(targetGap.gapEnd - 0.25, s + 5.8);
          if (canPlace(s, e, 0.25)) {
            reserve(s, e, charObj.card);
            shownActors.add(actorKey);
            shownCards.add(charObj.card);
            placedMidStarts.push(s);
            midPlacedCount++;
            continue;
          }
        }
      }
      unmentionedCast.push(charObj);
    }
  }

  // 2B. Interleave Deep Wikipedia BTS, Episode Facts, Guest Stars, Cast, Film Facts & Crew
  const wikiQueue = [];
  if (cfg.incWikiTrivia && Array.isArray(rawMeta.wikiTriviaCards)) {
    for (const w of rawMeta.wikiTriviaCards) {
      if (w && !shownCards.has(w)) {
        shownCards.add(w);
        wikiQueue.push(w);
      }
    }
  }

  const filmFactQueue = [];
  const pushUniqueFact = (card) => {
    if (card && !shownCards.has(card)) {
      shownCards.add(card);
      filmFactQueue.push(card);
    }
  };
  if (cfg.incFacts && Array.isArray(rawMeta.guestCards)) {
    rawMeta.guestCards.forEach(pushUniqueFact);
  }
  if (cfg.incAwards) pushUniqueFact(rawMeta.awardsCard);
  if (cfg.incFacts) {
    pushUniqueFact(rawMeta.financeCard);
    pushUniqueFact(rawMeta.detailsFactCard);
    pushUniqueFact(rawMeta.studioFactCard);
    pushUniqueFact(rawMeta.seriesScaleCard);
  }

  const uniqueCastQueue = [];
  if (cfg.incCharMention) {
    for (const u of unmentionedCast) {
      const actorKey = (u.actor || "").toLowerCase().trim();
      if (!actorKey || shownActors.has(actorKey) || shownCards.has(u.card)) continue;
      shownActors.add(actorKey);
      shownCards.add(u.card);
      uniqueCastQueue.push(u.card);
    }
  }

  const crewQueue = [];
  if (cfg.incCrew && Array.isArray(rawMeta.crewCards)) {
    for (const c of rawMeta.crewCards) {
      if (c && !shownCards.has(c)) {
        shownCards.add(c);
        crewQueue.push(c);
      }
    }
  }

  const midPool = [];
  while (
    wikiQueue.length > 0 ||
    filmFactQueue.length > 0 ||
    uniqueCastQueue.length > 0 ||
    crewQueue.length > 0
  ) {
    if (wikiQueue.length > 0) midPool.push(wikiQueue.shift());
    if (filmFactQueue.length > 0) midPool.push(filmFactQueue.shift());
    if (wikiQueue.length > 0) midPool.push(wikiQueue.shift());
    if (uniqueCastQueue.length > 0) midPool.push(uniqueCastQueue.shift());
    if (crewQueue.length > 0) midPool.push(crewQueue.shift());
  }

  const remainingBudget = Math.max(0, maxMidCards - midPlacedCount);
  const cardsToPlace = midPool.slice(0, remainingBudget);

  if (cardsToPlace.length > 0) {
    const shortCards = cardsToPlace.filter((c) => c.length <= 82);
    const longCards = cardsToPlace.filter((c) => c.length > 82);

    // Place longer 2-line trivia cards into silent gaps >= 3.0s
    if (longCards.length > 0) {
      const bigGaps = buildSilentGaps().filter(
        (g) => g.duration >= 3.0 && isWellSpaced(g.gapStart + 0.25)
      );
      const chosenBig = pickDistributedSlots(
        bigGaps.map((g) => ({
          start: g.gapStart + 0.25,
          end: Math.min(g.gapEnd - 0.25, g.gapStart + 7.2),
        })),
        longCards.length
      );
      for (let i = 0; i < chosenBig.length; i++) {
        const slot = chosenBig[i];
        if (isWellSpaced(slot.start) && canPlace(slot.start, slot.end, 0.25)) {
          reserve(slot.start, slot.end, longCards[i]);
          placedMidStarts.push(slot.start);
          midPlacedCount++;
        }
      }
    }

    // Place shorter cards into any silent gaps >= 2.05s
    if (shortCards.length > 0) {
      const anyGaps = buildSilentGaps().filter(
        (g) => g.duration >= 2.05 && isWellSpaced(g.gapStart + 0.25)
      );
      const chosenShort = pickDistributedSlots(
        anyGaps.map((g) => ({
          start: g.gapStart + 0.25,
          end: Math.min(g.gapEnd - 0.25, g.gapStart + 5.6),
        })),
        shortCards.length
      );
      for (let i = 0; i < chosenShort.length; i++) {
        const slot = chosenShort[i];
        if (isWellSpaced(slot.start) && canPlace(slot.start, slot.end, 0.25)) {
          reserve(slot.start, slot.end, shortCards[i]);
          placedMidStarts.push(slot.start);
          midPlacedCount++;
        }
      }
    }
  }

  // 3. Outro Cards at the End of the Episode / Movie
  const outroCards = [];
  if (cfg.incSoundtrack && rawMeta.soundtrackCard) outroCards.push(rawMeta.soundtrackCard);
  if (cfg.incRemaining && rawMeta.remainingCard) outroCards.push(rawMeta.remainingCard);

  let outroCursor = lastCueEndSec + 1.5;
  for (const card of outroCards) {
    if (canPlace(outroCursor, outroCursor + 6.5, 0.25)) {
      reserve(outroCursor, outroCursor + 6.5, card);
    }
    outroCursor += 7.0;
  }

  finalCues.sort((a, b) => a.startSec - b.startSec);
  return formatSrt(finalCues);
}

function formatSrt(cues) {
  return (
    cues
      .map((c, i) => `${i + 1}\n${secToSrt(c.startSec)} --> ${secToSrt(c.endSec)}\n${c.body}`)
      .join("\n\n") + "\n"
  );
}

function wrapCardText(text) {
  if (!text || text.includes("\n") || text.length <= 76) return text;
  const mid = Math.floor(text.length / 2);
  let splitAt = -1;
  for (let offset = 0; offset < 28; offset++) {
    if (text[mid + offset] === " ") {
      splitAt = mid + offset;
      break;
    }
    if (text[mid - offset] === " ") {
      splitAt = mid - offset;
      break;
    }
  }
  if (splitAt > 20 && splitAt < text.length - 15) {
    return `${text.slice(0, splitAt)}\n${text.slice(splitAt + 1)}`;
  }
  return text;
}

function splitRecapIntoReadableChunks(recapText, prevSeason, prevEp) {
  const clean = recapText.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return [];

  // Keep full synopsis up to 620 chars at sentence boundary
  let capped = clean;
  if (capped.length > 620) {
    const sub = capped.slice(0, 620);
    const lastPeriod = Math.max(sub.lastIndexOf(". "), sub.lastIndexOf("! "), sub.lastIndexOf("? "));
    capped = lastPeriod > 240 ? sub.slice(0, lastPeriod + 1) : sub.trim() + "...";
  }

  // Split into digestible ~85-char chunks so each card fits inside standard 3.2s-4.5s pauses!
  const words = capped.split(" ");
  const rawChunks = [];
  let current = "";

  for (const w of words) {
    if (!current) {
      current = w;
    } else if ((current + " " + w).length <= 88) {
      current += " " + w;
    } else {
      rawChunks.push(current);
      current = w;
    }
  }
  if (current) rawChunks.push(current);

  if (rawChunks.length === 1) {
    return [`⏪ Previously (S${prevSeason}E${prevEp}): ${rawChunks[0]}`];
  }

  return rawChunks.map((chunk, idx) =>
    idx === 0
      ? `⏪ Previously (S${prevSeason}E${prevEp} • 1/${rawChunks.length}): ${chunk}`
      : `⏪ (${idx + 1}/${rawChunks.length}): ${chunk}`
  );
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

function pickDistributedSlots(slots, count) {
  if (slots.length <= count) return slots;
  const picked = [];
  const used = new Set();
  for (let k = 0; k < count; k++) {
    const targetIdx = Math.floor(((k + 0.5) * slots.length) / count);
    let idx = targetIdx;
    while (used.has(idx) && idx + 1 < slots.length) idx++;
    if (!used.has(idx)) {
      used.add(idx);
      picked.push(slots[idx]);
    }
  }
  return picked.sort((a, b) => a.start - b.start);
}

function timeStrToSec(str) {
  if (!str) return 0;
  const clean = str.replace(",", ".");
  const [hms, ms = "0"] = clean.split(".");
  const parts = hms.split(":").map(Number);
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2] + Number(ms.padEnd(3, "0")) / 1000;
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1] + Number(ms.padEnd(3, "0")) / 1000;
  }
  return 0;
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

// ---------------- METADATA, INTRODB, DEEP TRIVIA & WIKIPEDIA BUILDER ----------------

async function buildRawMetaBundle(type, rawId, cfg) {
  const [imdbId, seasonStr, epStr] = rawId.split(":");
  const season = Number(seasonStr);
  const episode = Number(epStr);

  // 1. Parallel fetches: Cinemeta, TVMaze Show, IntroDB, Wikidata Core, Wikidata Cast+Roles, Wikidata Awards, OMDb
  const [cmData, tvShow, introSeg, wdCore, wdCastList, wdAwards, omdbData] = await Promise.all([
    fetchJson(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`),
    type === "series"
      ? fetchJson(`https://api.tvmaze.com/lookup/shows?imdb=${imdbId}`)
      : Promise.resolve(null),
    type === "series" && season && episode
      ? fetchIntroDbSegment(imdbId, season, episode)
      : Promise.resolve(null),
    fetchWikidataTitleCore(imdbId),
    fetchWikidataCastAndRoles(imdbId),
    fetchWikidataAwards(imdbId),
    cfg.omdbKey && cfg.omdbKey.trim()
      ? fetchJson(`https://www.omdbapi.com/?i=${imdbId}&apikey=${encodeURIComponent(cfg.omdbKey.trim())}`)
      : Promise.resolve(null),
  ]);

  const meta = cmData?.meta || null;
  const titleName = meta?.name || tvShow?.name || "";
  const currentTitleLower = titleName.toLowerCase().trim();
  const yearStr = String(meta?.year || (meta?.releaseInfo || "").slice(0, 4) || "");

  // 2. Fetch TVMaze Episodes + Episode Detail + Episode Crew + Top 8 Actors in parallel
  const [tvEpisodes, epDetail, topActors] = await Promise.all([
    type === "series" && tvShow?.id
      ? fetchJson(`https://api.tvmaze.com/shows/${tvShow.id}/episodes`)
      : Promise.resolve([]),
    type === "series" && tvShow?.id && season && episode
      ? fetchJson(`https://api.tvmaze.com/shows/${tvShow.id}/episodebynumber?season=${season}&number=${episode}`)
      : Promise.resolve(null),
    buildTop8Actors(type, tvShow?.id, meta, wdCastList),
  ]);

  const [epGuestCast, epCrew] = await Promise.all([
    epDetail?.id
      ? fetchJson(`https://api.tvmaze.com/episodes/${epDetail.id}/guestcast`)
      : Promise.resolve([]),
    epDetail?.id
      ? fetchJson(`https://api.tvmaze.com/episodes/${epDetail.id}/guestcrew`)
      : Promise.resolve([]),
  ]);

  // Extract episode-specific director/writer if available, falling back to show/movie director/writer
  const epDirector = Array.isArray(epCrew)
    ? epCrew.find((c) => /director/i.test(c.guestCrewType || ""))?.person?.name
    : "";
  const epWriter = Array.isArray(epCrew)
    ? epCrew.find((c) => /writer|written/i.test(c.guestCrewType || ""))?.person?.name
    : "";

  const directorName =
    epDirector || wdCore.directors[0] || (Array.isArray(meta?.director) ? meta.director[0] : "");
  const writerName =
    epWriter || wdCore.writers[0] || (Array.isArray(meta?.writer) ? meta.writer[0] : "");
  const composerName = wdCore.composers[0] || "";
  const cinematographerName = wdCore.cinematographers[0] || "";

  const guestNames = Array.isArray(epGuestCast)
    ? epGuestCast.map((g) => g?.person?.name).filter(Boolean).slice(0, 5)
    : [];

  const allPeopleNames = [
    ...topActors.map((a) => a.name),
    ...guestNames,
    directorName,
    writerName,
    composerName,
    cinematographerName,
  ].filter(Boolean);

  const [wikiTriviaCards, wdWorksMap, tvmazeCreditsList] = await Promise.all([
    fetchInterestingWikipediaTrivia({
      knownTitle: wdCore.enwikiTitle,
      titleName,
      yearStr,
      type,
      episodeName: epDetail?.name || "",
      season,
    }),
    fetchPeopleFamousWorksBatch(allPeopleNames),
    Promise.all(
      topActors.map((a) =>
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
      if (!k || seen.has(k) || k.includes(currentTitleLower)) continue;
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
        if (!k || seen.has(k) || k.includes(currentTitleLower)) continue;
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

  // 1B. Episode-Specific Info Card
  let episodeInfoCard = "";
  if (type === "series" && epDetail?.name) {
    const epRating = epDetail.rating?.average ? `• ⭐ ${epDetail.rating.average}/10` : "";
    const aired = epDetail.airdate ? `• Aired ${formatReadableDate(epDetail.airdate)}` : "";
    episodeInfoCard = `🎟️ S${season}E${episode} "${epDetail.name}" ${aired} ${epRating}`.trim();
  }

  // 2. Opening Cast List (Top 5)
  const introCastCard =
    topActors.length > 0
      ? `🎭 Cast: ${topActors.slice(0, 5).map((a) => a.name).join(", ")}`
      : "";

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
  } else if (writerName) {
    startBits.push(`Writer: ${writerName}`);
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

  // 5. Previous Episode Recap (Uncut, Multi-Chunk Readable Format!)
  let recapChunks = [];
  if (type === "series" && season && episode > 1) {
    let rawSummary = "";
    if (Array.isArray(tvEpisodes)) {
      const prev = tvEpisodes.find(
        (e) => Number(e.season) === season && Number(e.number) === episode - 1
      );
      if (prev?.summary) rawSummary = prev.summary;
    }
    if (!rawSummary && Array.isArray(meta?.videos)) {
      const cmPrev = meta.videos.find(
        (v) => Number(v.season) === season && Number(v.episode || v.number) === episode - 1
      );
      if (cmPrev?.overview || cmPrev?.description) {
        rawSummary = cmPrev.overview || cmPrev.description;
      }
    }
    if (rawSummary) {
      recapChunks = splitRecapIntoReadableChunks(rawSummary, season, episode - 1);
    }
  }

  // 6. Single Unified Card per Cast Member (Role + Famous Works + Birth Year/Place)
  const characters = topActors.map((actor, idx) => {
    const works = getNotableWorks(actor.name, idx);
    const workSuffix = works.length > 0 ? ` (${works.join(", ")})` : "";
    const birthYear = (actor.dob || "").slice(0, 4);
    const bioSuffix =
      actor.pob && birthYear
        ? ` • ${actor.pob}, ${birthYear}`
        : birthYear
        ? ` • b. ${birthYear}`
        : "";

    const card = actor.character
      ? `👤 ${actor.character}, played by ${actor.name}${workSuffix}${bioSuffix}`
      : `🎭 ${actor.name}${workSuffix}${bioSuffix}`;

    return {
      actor: actor.name,
      character: actor.character,
      tokens: extractCharacterTokens(actor.character),
      card,
    };
  });

  // Episode Guest Stars WITH their famous works
  const guestCards = [];
  if (Array.isArray(epGuestCast) && epGuestCast.length > 0) {
    const seenGuests = new Set(topActors.map((a) => a.name.toLowerCase().trim()));
    for (const g of epGuestCast) {
      const gName = g?.person?.name;
      const gChar = g?.character?.name || "";
      if (!gName || seenGuests.has(gName.toLowerCase().trim())) continue;
      seenGuests.add(gName.toLowerCase().trim());
      const works = getNotableWorks(gName);
      const workSuffix = works.length > 0 ? ` (${works.join(", ")})` : "";
      const line = gChar
        ? `🌟 Guest Star: ${gChar}, played by ${gName}${workSuffix}`
        : `🌟 Guest Star: ${gName}${workSuffix}`;
      guestCards.push(line);
      if (guestCards.length >= 5) break;
    }
  }

  // 7. Crew Cards (Director, Writer, Composer, Cinematographer)
  const crewCards = [];
  if (directorName) {
    const w = getNotableWorks(directorName);
    crewCards.push(`🎥 Directed by ${directorName}${w.length ? ` (${w.join(", ")})` : ""}`);
  }
  if (writerName && writerName !== directorName) {
    const w = getNotableWorks(writerName);
    const label = type === "series" ? "Written/Created by" : "Written by";
    crewCards.push(`✍️ ${label} ${writerName}${w.length ? ` (${w.join(", ")})` : ""}`);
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
    detailsFactCard = detailBits.join(" • ");
  }

  // 10. Studio & Narrative Setting Card
  let studioFactCard = "";
  const studioBits = [];
  if (wdCore.prodCompanies.length > 0) {
    studioBits.push(`🏢 Produced by ${wdCore.prodCompanies.slice(0, 2).join(", ")}`);
  }
  if (wdCore.narrativeLocations.length > 0) {
    studioBits.push(`🗺️ Set in ${wdCore.narrativeLocations.slice(0, 2).join(", ")}`);
  }
  if (studioBits.length > 0) {
    studioFactCard = studioBits.join(" • ");
  }

  // 10B. Series Scale Card (Total Episodes & Seasons)
  let seriesScaleCard = "";
  if (type === "series" && Array.isArray(tvEpisodes) && tvEpisodes.length > 0) {
    const validEps = tvEpisodes.filter((e) => Number(e.season) >= 1 && Number(e.number) >= 1);
    const totalSeasons = new Set(validEps.map((e) => Number(e.season))).size;
    if (validEps.length > 0 && totalSeasons > 0) {
      seriesScaleCard = `📺 Series Run: ${validEps.length} episodes across ${totalSeasons} ${totalSeasons === 1 ? "season" : "seasons"}`;
    }
  }

  // 11. Oscars, Primetime Emmys, Major Awards & Multi-Source Ratings Card
  let awardsCard = "";
  const awardBits = [];
  if (wdAwards.oscarWins > 0) {
    const total = Math.max(wdAwards.oscarWins, wdAwards.oscarNoms);
    awardBits.push(
      total > wdAwards.oscarWins
        ? `🏆 Won ${wdAwards.oscarWins} of ${total} Oscar nominations`
        : `🏆 Won ${wdAwards.oscarWins} ${wdAwards.oscarWins === 1 ? "Oscar" : "Oscars"}`
    );
  } else if (wdAwards.oscarNoms > 0) {
    awardBits.push(
      `🏆 Nominated for ${wdAwards.oscarNoms} ${wdAwards.oscarNoms === 1 ? "Oscar" : "Oscars"}`
    );
  }

  if (wdAwards.emmyWins > 0) {
    const total = Math.max(wdAwards.emmyWins, wdAwards.emmyNoms);
    awardBits.push(
      total > wdAwards.emmyWins
        ? `🏆 Won ${wdAwards.emmyWins} Primetime Emmys (${total} nominations)`
        : `🏆 Won ${wdAwards.emmyWins} Primetime ${wdAwards.emmyWins === 1 ? "Emmy" : "Emmys"}`
    );
  } else if (wdAwards.emmyNoms > 0) {
    awardBits.push(
      `🏆 Nominated for ${wdAwards.emmyNoms} Primetime ${wdAwards.emmyNoms === 1 ? "Emmy" : "Emmys"}`
    );
  }

  if (awardBits.length === 0 && wdAwards.otherAwards.length > 0) {
    awardBits.push(`🏆 Won ${wdAwards.otherAwards.slice(0, 2).join(", ")}`);
  } else if (awardBits.length === 0 && omdbData?.Awards && omdbData.Awards !== "N/A") {
    awardBits.push(`🏆 ${omdbData.Awards}`);
  } else if (awardBits.length === 0 && meta?.awards && !/^n\/a$/i.test(meta.awards.trim())) {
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
    awardsCard = awardBits.slice(0, 2).join("\n");
  }

  // 12. Outro Soundtrack & Theme Card
  let soundtrackCard = "";
  const soundBits = [];
  if (wdCore.theme) soundBits.push(`Theme: "${wdCore.theme}"`);
  if (wdCore.soundtrack) soundBits.push(`Soundtrack: ${wdCore.soundtrack}`);
  if (composerName) soundBits.push(`Score: ${composerName}`);
  if (soundBits.length > 0) {
    soundtrackCard = `🎶 ${soundBits.join(" · ")}`;
  }

  // 13. Outro Remaining Seasons & Episodes Card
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
    intro: introSeg,
    infoCard,
    episodeInfoCard,
    introCastCard,
    startFactCard,
    statusCard,
    recapChunks,
    characters,
    guestCards,
    crewCards,
    financeCard,
    detailsFactCard,
    studioFactCard,
    seriesScaleCard,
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

async function buildTop8Actors(type, tvMazeShowId, meta, wdCastList) {
  const wdMap = new Map();
  for (const item of wdCastList || []) {
    wdMap.set(item.name.toLowerCase().trim(), item);
  }

  let actors = [];

  if (type === "series" && tvMazeShowId) {
    const castData = await fetchJson(`https://api.tvmaze.com/shows/${tvMazeShowId}/cast`);
    if (Array.isArray(castData) && castData.length > 0) {
      const seen = new Set();
      for (const entry of castData) {
        const name = entry?.person?.name;
        const key = (name || "").toLowerCase().trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const wd = wdMap.get(key);
        actors.push({
          name,
          tvmazePersonId: entry.person.id,
          character: entry.character?.name || wd?.character || "",
          dob: entry.person.birthday || wd?.dob || "",
          pob: entry.person.country?.name || wd?.pob || "",
        });
        if (actors.length >= 8) break;
      }
    }
  }

  if (actors.length === 0) {
    const seen = new Set();
    const cmCast = Array.isArray(meta?.cast) ? meta.cast : [];
    for (const name of cmCast) {
      const key = (name || "").toLowerCase().trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const wd = wdMap.get(key);
      actors.push({
        name,
        tvmazePersonId: null,
        character: wd?.character || "",
        dob: wd?.dob || "",
        pob: wd?.pob || "",
      });
      if (actors.length >= 8) break;
    }

    for (const wd of wdCastList || []) {
      if (actors.length >= 8) break;
      const key = (wd.name || "").toLowerCase().trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      actors.push({
        name: wd.name,
        tvmazePersonId: null,
        character: wd.character || "",
        dob: wd.dob || "",
        pob: wd.pob || "",
      });
    }
  }

  return actors;
}

// ---------------- FAST WIKIDATA & DEEP WIKIPEDIA TRIVIA ----------------

async function fetchWikidataTitleCore(imdbId) {
  const out = {
    startDate: "",
    budget: 0,
    boxOffice: 0,
    locations: [],
    narrativeLocations: [],
    basedOn: "",
    basedOnAuthor: "",
    seriesName: "",
    directors: [],
    writers: [],
    composers: [],
    cinematographers: [],
    prodCompanies: [],
    theme: "",
    soundtrack: "",
    enwikiTitle: "",
  };

  try {
    const sparql = `SELECT
      (SAMPLE(?startDate) AS ?sDate)
      (SAMPLE(?pubDate) AS ?pDate)
      (SAMPLE(?budget) AS ?bud)
      (SAMPLE(?boxOffice) AS ?bo)
      (SAMPLE(?article) AS ?wiki)
      (GROUP_CONCAT(DISTINCT ?locLabel; separator="|") AS ?locs)
      (GROUP_CONCAT(DISTINCT ?setLocLabel; separator="|") AS ?setLocs)
      (GROUP_CONCAT(DISTINCT ?basedOnLabel; separator="|") AS ?basedOns)
      (GROUP_CONCAT(DISTINCT ?authorLabel; separator="|") AS ?authors)
      (GROUP_CONCAT(DISTINCT ?seriesLabel; separator="|") AS ?seriesList)
      (GROUP_CONCAT(DISTINCT ?dirLabel; separator="|") AS ?dirs)
      (GROUP_CONCAT(DISTINCT ?writerLabel; separator="|") AS ?writers)
      (GROUP_CONCAT(DISTINCT ?compLabel; separator="|") AS ?comps)
      (GROUP_CONCAT(DISTINCT ?cinLabel; separator="|") AS ?cins)
      (GROUP_CONCAT(DISTINCT ?prodCoLabel; separator="|") AS ?prodCos)
      (GROUP_CONCAT(DISTINCT ?themeLabel; separator="|") AS ?themes)
      (GROUP_CONCAT(DISTINCT ?stLabel; separator="|") AS ?sts)
    WHERE {
      ?item wdt:P345 "${imdbId}".
      OPTIONAL { ?item wdt:P580 ?startDate. }
      OPTIONAL { ?item wdt:P577 ?pubDate. }
      OPTIONAL { ?item wdt:P2130 ?budget. }
      OPTIONAL { ?item wdt:P2142 ?boxOffice. }
      OPTIONAL { ?item wdt:P915 ?loc. ?loc rdfs:label ?locLabel. FILTER(LANG(?locLabel) = "en") }
      OPTIONAL { ?item wdt:P840 ?setLoc. ?setLoc rdfs:label ?setLocLabel. FILTER(LANG(?setLocLabel) = "en") }
      OPTIONAL {
        ?item wdt:P144 ?basedOn.
        ?basedOn rdfs:label ?basedOnLabel. FILTER(LANG(?basedOnLabel) = "en")
        OPTIONAL { ?basedOn wdt:P50 ?author. ?author rdfs:label ?authorLabel. FILTER(LANG(?authorLabel) = "en") }
      }
      OPTIONAL { ?item wdt:P179 ?series. ?series rdfs:label ?seriesLabel. FILTER(LANG(?seriesLabel) = "en") }
      OPTIONAL { ?item wdt:P57 ?dir. ?dir rdfs:label ?dirLabel. FILTER(LANG(?dirLabel) = "en") }
      OPTIONAL { ?item wdt:P58 ?writer. ?writer rdfs:label ?writerLabel. FILTER(LANG(?writerLabel) = "en") }
      OPTIONAL { ?item wdt:P86 ?comp. ?comp rdfs:label ?compLabel. FILTER(LANG(?compLabel) = "en") }
      OPTIONAL { ?item wdt:P344 ?cin. ?cin rdfs:label ?cinLabel. FILTER(LANG(?cinLabel) = "en") }
      OPTIONAL { ?item wdt:P272 ?prodCo. ?prodCo rdfs:label ?prodCoLabel. FILTER(LANG(?prodCoLabel) = "en") }
      OPTIONAL { ?item wdt:P942 ?theme. ?theme rdfs:label ?themeLabel. FILTER(LANG(?themeLabel) = "en") }
      OPTIONAL { ?item wdt:P406 ?st. ?st rdfs:label ?stLabel. FILTER(LANG(?stLabel) = "en") }
      OPTIONAL { ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>. }
    }`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.5 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return out;
    const data = await res.json();
    const r = data.results?.bindings?.[0];
    if (!r) return out;

    const splitPipe = (field) =>
      (field?.value || "")
        .split("|")
        .map((s) => s.trim())
        .filter((s) => s && !/^Q\d+$/.test(s));

    out.startDate = r.sDate?.value || r.pDate?.value || "";
    out.budget = Number(r.bud?.value) || 0;
    out.boxOffice = Number(r.bo?.value) || 0;
    out.locations = splitPipe(r.locs);
    out.narrativeLocations = splitPipe(r.setLocs);
    out.basedOn = splitPipe(r.basedOns)[0] || "";
    out.basedOnAuthor = splitPipe(r.authors)[0] || "";
    out.seriesName = splitPipe(r.seriesList)[0] || "";
    out.directors = splitPipe(r.dirs);
    out.writers = splitPipe(r.writers);
    out.composers = splitPipe(r.comps);
    out.cinematographers = splitPipe(r.cins);
    out.prodCompanies = splitPipe(r.prodCos);
    out.theme = splitPipe(r.themes)[0] || "";
    out.soundtrack = splitPipe(r.sts)[0] || "";

    if (r.wiki?.value) {
      const slug = r.wiki.value.split("/wiki/")[1];
      if (slug) out.enwikiTitle = decodeURIComponent(slug).replace(/_/g, " ");
    }
  } catch {}

  return out;
}

async function fetchWikidataCastAndRoles(imdbId) {
  const list = [];
  try {
    const sparql = `SELECT ?actorName (SAMPLE(?charName) AS ?role) (SAMPLE(?dob) AS ?birth) (SAMPLE(?pobName) AS ?pob) WHERE {
      ?item wdt:P345 "${imdbId}";
            p:P161 ?stmt.
      ?stmt ps:P161 ?actor.
      ?actor rdfs:label ?actorName. FILTER(LANG(?actorName) = "en")
      OPTIONAL { ?stmt pq:P453 ?char. ?char rdfs:label ?charName. FILTER(LANG(?charName) = "en") }
      OPTIONAL { ?actor wdt:P569 ?dob. }
      OPTIONAL { ?actor wdt:P19 ?pobItem. ?pobItem rdfs:label ?pobName. FILTER(LANG(?pobName) = "en") }
    } GROUP BY ?actorName LIMIT 14`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.5 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(3500),
      }
    );
    if (!res.ok) return list;
    const data = await res.json();
    for (const r of data.results?.bindings || []) {
      const name = r.actorName?.value;
      if (!name) continue;
      list.push({
        name,
        character: r.role?.value || "",
        dob: r.birth?.value || "",
        pob: r.pob?.value || "",
      });
    }
  } catch {}
  return list;
}

async function fetchWikidataAwards(imdbId) {
  const out = { oscarWins: 0, oscarNoms: 0, emmyWins: 0, emmyNoms: 0, otherAwards: [] };
  try {
    const sparql = `SELECT ?awardLabel ?nomLabel WHERE {
      ?item wdt:P345 "${imdbId}".
      { ?item wdt:P166 ?award. } UNION { ?item wdt:P1411 ?nom. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    } LIMIT 80`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.5 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!res.ok) return out;
    const data = await res.json();
    const rows = data.results?.bindings || [];

    const oscarWinSet = new Set();
    const oscarNomSet = new Set();
    const emmyWinSet = new Set();
    const emmyNomSet = new Set();
    const otherSet = new Set();

    for (const r of rows) {
      const w = r.awardLabel?.value || "";
      const n = r.nomLabel?.value || "";
      if (w && !/^Q\d+$/.test(w)) {
        if (/academy award|oscar/i.test(w)) oscarWinSet.add(w);
        else if (/emmy/i.test(w)) emmyWinSet.add(w);
        else otherSet.add(w);
      }
      if (n && !/^Q\d+$/.test(n)) {
        if (/academy award|oscar/i.test(n)) oscarNomSet.add(n);
        else if (/emmy/i.test(n)) emmyNomSet.add(n);
      }
    }

    out.oscarWins = oscarWinSet.size;
    out.oscarNoms = oscarNomSet.size;
    out.emmyWins = emmyWinSet.size;
    out.emmyNoms = emmyNomSet.size;
    out.otherAwards = Array.from(otherSet);
  } catch {}
  return out;
}

async function fetchPeopleFamousWorksBatch(names) {
  const map = new Map();
  const uniqueNames = Array.from(new Set(names.filter(Boolean))).slice(0, 14);
  if (uniqueNames.length === 0) return map;

  try {
    const values = uniqueNames.map((n) => `"${n.replace(/["\\]/g, "")}"@en`).join(" ");
    const sparql = `SELECT ?name ?workTitle ?sl WHERE {
      VALUES ?name { ${values} }
      VALUES ?wType { wd:Q11424 wd:Q5398426 }
      ?person rdfs:label ?name;
              wdt:P31 wd:Q5.
      { ?work wdt:P161 ?person. }
      UNION { ?work wdt:P57 ?person. }
      UNION { ?work wdt:P86 ?person. }
      UNION { ?work wdt:P344 ?person. }
      UNION { ?work wdt:P58 ?person. }
      ?work wdt:P31 ?wType;
            wikibase:sitelinks ?sl;
            rdfs:label ?workTitle.
      FILTER(LANG(?workTitle) = "en" && ?sl >= 18)
    } ORDER BY DESC(?sl) LIMIT 140`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "DetailSubsWorker/2.5 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return map;
    const data = await res.json();
    for (const r of data.results?.bindings || []) {
      const person = r.name?.value;
      const work = r.workTitle?.value;
      if (!person || !work || /^Q\d+$/.test(work)) continue;
      const k = person.toLowerCase();
      if (!map.has(k)) map.set(k, []);
      const list = map.get(k);
      if (!list.includes(work)) list.push(work);
    }
  } catch {}

  return map;
}

async function fetchInterestingWikipediaTrivia({
  knownTitle,
  titleName,
  yearStr,
  type,
  episodeName,
  season,
}) {
  try {
    const pagesToMine = [];

    // 1. Main Show / Movie Wikipedia page
    let mainPage = knownTitle;
    if (!mainPage && titleName) {
      const suffix = type === "series" ? "TV series" : `${yearStr} film`;
      const sData = await fetchJson(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          `${titleName} ${suffix}`
        )}&srlimit=1&format=json`
      );
      mainPage = sData?.query?.search?.[0]?.title || "";
    }
    if (mainPage) pagesToMine.push({ page: mainPage, isEpisodePage: false });

    // 2. For TV Episodes: Search for the Episode's Wikipedia page OR Season page mentioning this episode
    if (type === "series" && episodeName && titleName) {
      const epSearch = await fetchJson(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          `"${episodeName}" "${titleName}"`
        )}&srlimit=3&format=json`
      );
      const hits = epSearch?.query?.search || [];
      for (const h of hits) {
        const t = (h.title || "").toLowerCase();
        if (!t || t === mainPage.toLowerCase()) continue;
        if (t.includes(episodeName.toLowerCase()) || t.includes(`season ${season}`) || t.includes("episodes")) {
          pagesToMine.unshift({ page: h.title, isEpisodePage: true });
          break;
        }
      }
    }

    if (pagesToMine.length === 0) return [];

    const sectionHtmlTasks = [];
    for (const target of pagesToMine.slice(0, 2)) {
      sectionHtmlTasks.push(
        (async () => {
          const secData = await fetchJson(
            `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(
              target.page
            )}&prop=sections&format=json`
          );
          const sections = secData?.parse?.sections || [];
          const btsSections = sections
            .filter(
              (s) =>
                s.toclevel <= 3 &&
                /production|development|casting|filming|writing|conception|music|soundtrack|visual effects|animation|themes|cultural|references|impact|legacy|inspiration|background|design|costume|stunts|critical response|reception/i.test(
                  s.line
                )
            )
            .slice(0, target.isEpisodePage ? 4 : 6);

          const htmls = await Promise.all(
            btsSections.map((sec) =>
              fetchJson(
                `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(
                  target.page
                )}&section=${sec.index}&prop=text&format=json`
              ).then((d) => ({
                html: d?.parse?.text?.["*"] || "",
                isEpisode: target.isEpisodePage,
              }))
            )
          );
          return htmls;
        })()
      );
    }

    const nestedResults = await Promise.all(sectionHtmlTasks);
    const allBlocks = nestedResults.flat();

    const stripHtml = (html) =>
      html
        .replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, "")
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<table[^>]*>[\s\S]*?<\/table>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/&ndash;|&mdash;/g, "–")
        .replace(/\s+/g, " ")
        .trim();

    const highHookRegex = /\b(originally|auditioned|turned down|written for|inspired by|based on a real|improvised|ad-libbed|one take|practical effects|no cgi|without cgi|reshoots|deleted scene|easter egg|cameo|uncredited|working title|originally titled|pitched|rejected|censored|banned|guinness|world record|real-life|secretly|accidentally|rehearsed|stunt|miniature|prosthetic|running gag|catchphrase|chemistry)\b/i;
    const mediumHookRegex = /\b(filmed|shot|shooting|cast|casting|composer|composed|score|soundtrack|screenplay|script|location|budget|parody|homage|referenced|created|developed|voice|animated|character|theme song|came up with|critics|praised|directed|written)\b/i;
    const boringOrSpoilerRegex = /\b(dies|killed|murdered|twist|ending|betrays|reveals that|is an american|distributed by|review aggregator|rotten tomatoes|metacritic|nielsen|viewers watched|million viewers|season finale)\b/i;

    const scoredCandidates = [];
    const seenPrefixes = new Set();

    for (const blk of allBlocks) {
      const plain = stripHtml(blk.html);
      const sentences = plain.split(/(?<=[.!?])\s+/);

      for (const s of sentences) {
        const clean = s.trim();
        if (clean.length < 45 || clean.length > 230) continue;
        if (boringOrSpoilerRegex.test(clean)) continue;
        if (/^(however|meanwhile|in addition|furthermore|according to|on the other hand|it also|she also|he also|they also),?/i.test(clean)) {
          continue;
        }

        let score = 1; // Every sentence from Production/Writing/Casting/Cultural sections starts eligible
        if (blk.isEpisode) score += 4;
        if (episodeName && clean.toLowerCase().includes(episodeName.toLowerCase())) score += 4;
        if (highHookRegex.test(clean)) score += 5;
        if (mediumHookRegex.test(clean)) score += 2;
        if (/\d{4}|million|days|hours|times|first/i.test(clean)) score += 1;

        const prefix = clean.slice(0, 30).toLowerCase();
        if (seenPrefixes.has(prefix)) continue;
        seenPrefixes.add(prefix);

        const icon = blk.isEpisode ? "🎟️" : "💡";
        scoredCandidates.push({ score, text: `${icon} ${clean}` });
      }
    }

    scoredCandidates.sort((a, b) => b.score - a.score);
    return scoredCandidates.slice(0, 26).map((c) => c.text);
  } catch {
    return [];
  }
}

async function fetchJson(url) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "DetailSubsWorker/2.5 (Stremio Addon)" },
      signal: AbortSignal.timeout(4500),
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
  }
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
      <div class="sub">IntroDB Skip • Uncut Recaps • Deep Episode & Movie BTS Trivia</div>
    </div>
  </div>
  <div class="slider-bar"></div>

  <div class="row">
    <label class="field">Addon Name
      <input type="text" id="name" value="DetailSubs" placeholder="DetailSubs" />
    </label>
    <label class="field">Trivia & BTS Density
      <select id="density">
        <option value="rich" selected>Rich (Max Trivia)</option>
        <option value="balanced">Balanced</option>
        <option value="light">Light</option>
        <option value="off">Off (Clean Subs Only)</option>
      </select>
    </label>
  </div>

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
    ⏭️ 01:15 (IntroDB Skip Hint • Intro kept clear of info cards)<br/>
    🏆 Won 10 Primetime Emmys (30 nominations)<br/>
    💡 Ranked episode & show behind-the-scenes stories + uncut recaps
  </div>

  <div class="section">IntroDB, Opening & Ending Cards</div>
  <label class="chk"><input type="checkbox" id="incIntroSkip" checked /> IntroDB Skip Hint (⏭️ MM:SS) & Skip Placing Cards in Intro</label>
  <label class="chk"><input type="checkbox" id="incInfo" checked /> Opening Info Card (Title, Episode Details, Rating, Runtime)</label>
  <label class="chk"><input type="checkbox" id="incIntroCast" checked /> Opening Top 5 Cast List</label>
  <label class="chk"><input type="checkbox" id="incStatus" checked /> Show Status (Running / Ended / Cancelled)</label>
  <label class="chk"><input type="checkbox" id="incRecap" checked /> Previous Episode Recap (Uncut, Multi-Card Paced)</label>
  <label class="chk"><input type="checkbox" id="incSoundtrack" checked /> End-Credits Soundtrack, Theme & Score</label>
  <label class="chk"><input type="checkbox" id="incRemaining" checked /> Remaining Seasons & Episodes (at episode end)</label>

  <div class="section bts">Behind-the-Scenes Trivia, Cast & Crew</div>
  <label class="chk"><input type="checkbox" id="incWikiTrivia" checked /> Deep Episode & Show/Movie Behind-the-Scenes Trivia (Ranked)</label>
  <label class="chk"><input type="checkbox" id="incCharMention" checked /> Unique Cast & First-Mention Character Cards (with famous works)</label>
  <label class="chk"><input type="checkbox" id="incFacts" checked /> Episode Guest Stars (with works), Budget/ROI, Locations & Scale</label>
  <label class="chk"><input type="checkbox" id="incCrew" checked /> Episode/Show Director, Writer, Composer & Cinematographer</label>
  <label class="chk"><input type="checkbox" id="incAwards" checked /> Emmys, Oscars & Critic Scores (IMDb / RT / Metacritic)</label>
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
      density: document.getElementById("density").value,
      wyzieKey: document.getElementById("wyzieKey").value.trim(),
      subdlKey: document.getElementById("subdlKey").value.trim(),
      omdbKey: document.getElementById("omdbKey").value.trim(),
      lang: document.getElementById("lang").value,
      sdh: document.getElementById("sdh").value,
      limit: Number(document.getElementById("limit").value),
      incIntroSkip: document.getElementById("incIntroSkip").checked,
      incInfo: document.getElementById("incInfo").checked,
      incIntroCast: document.getElementById("incIntroCast").checked,
      incWikiTrivia: document.getElementById("incWikiTrivia").checked,
      incCharMention: document.getElementById("incCharMention").checked,
      incCrew: document.getElementById("incCrew").checked,
      incFacts: document.getElementById("incFacts").checked,
      incAwards: document.getElementById("incAwards").checked,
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
