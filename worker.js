const ADDON_LOGO_URL =
  "https://raw.githubusercontent.com/theworldiwouldcreate/Detailsubs/main/logo.png";

export default {
  async fetch(request) {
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
        id: "community.detailedsubs." + simpleHash(cfg.name + cfg.lang + cfg.limit),
        version: "1.7.0",
        name: cfg.name || "Detailed Subs",
        description: `Detailed subtitles (${cfg.lang.toUpperCase()}) with Overlap-Free Intro Cards, Show & Cast Fun Facts, Top 5 Cast Spotlights & Remaining Episodes.`,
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

    // 5. Subtitle Proxy & Injector Endpoint
    if (route === "sub") {
      const subUrl = url.searchParams.get("u");
      const type = url.searchParams.get("t");
      const rawId = url.searchParams.get("id");
      if (!subUrl) return new Response("Missing url", { status: 400, headers: cors });

      const processedSrt = await processSubtitle(subUrl, type, rawId, cfg);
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
    name: "Detailed Subs",
    wyzieKey: "",
    subdlKey: "",
    lang: "en",
    sdh: "prioritize",
    limit: 15,
    incInfo: true,
    incIntroCast: true,
    incFacts: true,
    incCast: true,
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

  // 1. Optional Wyzie Subs (1,000 req/day free with key)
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

  // 2. Optional SubDL (2,000 searches/day free with key)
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

  // 3. Keyless OpenSubtitles v3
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
      headers: { "User-Agent": "Mozilla/5.0 Stremio-DetailedSubs/1.7" },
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

// ---------------- SUBTITLE PROCESSING & OVERLAP-FREE INJECTION ----------------

async function processSubtitle(subUrl, type, rawId, cfg) {
  const [subRes, metaBundle] = await Promise.all([
    fetchSubtitleText(subUrl),
    buildMetaBundle(type, rawId, cfg),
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

    // Normalize 1-3 digit VTT/SRT milliseconds to standard HH:MM:SS,mmm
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

  // Track every occupied time range so injected cards NEVER collide with dialogue/SDH lines
  const occupied = parsedCues.map((c) => ({ start: c.startSec, end: c.endSec }));
  const finalCues = parsedCues.map((c) => ({
    startSec: c.startSec,
    timing: c.timing,
    body: c.body,
  }));

  const canPlace = (start, end, pad = 0.35) => {
    if (start < 0.3 || end - start < 2.2) return false;
    for (const iv of occupied) {
      if (end + pad > iv.start && start - pad < iv.end) {
        return false;
      }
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

  // 1. Place as many Intro Cards as fit cleanly BEFORE the first dialogue/SDH line
  const queuedIntroCards = [...metaBundle.introCards];
  if (queuedIntroCards.length > 0 && firstDialogueSec >= 3.4) {
    const availablePre = firstDialogueSec - 0.85;
    const minSlotPerCard = 3.0;
    const maxPreFit = Math.floor(availablePre / minSlotPerCard);

    if (maxPreFit > 0) {
      const countToPlace = Math.min(queuedIntroCards.length, maxPreFit);
      const step = Math.min(4.6, availablePre / countToPlace);
      const dur = Math.max(2.5, step - 0.25);
      let cursor = 0.5;

      for (let i = 0; i < countToPlace; i++) {
        const s = cursor;
        const e = s + dur;
        if (canPlace(s, e, 0.35)) {
          reserve(s, e, queuedIntroCards[0]);
          queuedIntroCards.shift();
        }
        cursor += step;
      }
    }
  }

  // Build ordered list of silent gaps between original cues
  const rawGaps = [];
  for (let i = 0; i < parsedCues.length - 1; i++) {
    const gapStart = parsedCues[i].endSec;
    const gapEnd = parsedCues[i + 1].startSec;
    if (gapEnd - gapStart >= 3.6) {
      rawGaps.push({ gapStart, gapEnd, duration: gapEnd - gapStart });
    }
  }

  // 2. Any Intro Cards that didn't fit before a cold open go into the earliest silent gaps
  if (queuedIntroCards.length > 0 && rawGaps.length > 0) {
    for (const gap of rawGaps) {
      if (queuedIntroCards.length === 0) break;
      let cursor = gap.gapStart + 0.45;
      const limitEnd = gap.gapEnd - 0.45;

      while (queuedIntroCards.length > 0 && limitEnd - cursor >= 2.7) {
        const dur = Math.min(4.4, limitEnd - cursor);
        if (canPlace(cursor, cursor + dur, 0.35)) {
          reserve(cursor, cursor + dur, queuedIntroCards.shift());
          cursor += dur + 0.3;
        } else {
          cursor += 0.5;
        }
      }
    }
  }

  // 3. Distribute Top 5 Cast Spotlights across remaining silent gaps in the episode/movie
  if (cfg.incCast && metaBundle.castCards.length > 0 && rawGaps.length > 0) {
    const usableGaps = rawGaps.filter((g) => g.gapEnd <= lastCueEndSec - 5.0);
    let candidateGaps = usableGaps.filter((g) => g.duration >= 7.5);
    if (candidateGaps.length < metaBundle.castCards.length) {
      candidateGaps = usableGaps.filter((g) => g.duration >= 5.2);
    }
    if (candidateGaps.length < metaBundle.castCards.length) {
      candidateGaps = usableGaps.filter((g) => g.duration >= 3.8);
    }

    const chosenGaps = pickDistributedGaps(candidateGaps, metaBundle.castCards.length);

    chosenGaps.forEach((gap, idx) => {
      const cardText = metaBundle.castCards[idx];
      if (!cardText) return;
      const s = gap.gapStart + 0.6;
      const e = Math.min(gap.gapEnd - 0.5, s + 6.2);
      if (canPlace(s, e, 0.35)) {
        reserve(s, e, cardText);
      }
    });
  }

  // 4. Outro Cards at the End of the Episode (Remaining Seasons & Episodes)
  let outroCursor = lastCueEndSec + 1.5;
  for (const card of metaBundle.outroCards) {
    if (canPlace(outroCursor, outroCursor + 6.0, 0.35)) {
      reserve(outroCursor, outroCursor + 6.0, card);
    }
    outroCursor += 6.5;
  }

  // Sort strictly chronologically
  finalCues.sort((a, b) => a.startSec - b.startSec);

  return finalCues.map((c, i) => `${i + 1}\n${c.timing}\n${c.body}`).join("\n\n");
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

// ---------------- METADATA, FUN FACTS & TOP 5 CAST BUILDER ----------------

async function buildMetaBundle(type, rawId, cfg) {
  const introCards = [];
  const castCards = [];
  const outroCards = [];

  const [imdbId, seasonStr, epStr] = rawId.split(":");
  const season = Number(seasonStr);
  const episode = Number(epStr);

  const [cmData, tvShow] = await Promise.all([
    fetchJson(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`),
    type === "series"
      ? fetchJson(`https://api.tvmaze.com/lookup/shows?imdb=${imdbId}`)
      : Promise.resolve(null),
  ]);

  const meta = cmData?.meta || null;
  const currentTitle = (meta?.name || tvShow?.name || "").toLowerCase().trim();

  let top5Actors = [];
  if (cfg.incIntroCast || cfg.incCast) {
    top5Actors = await getTop5ActorsBase(type, tvShow?.id, meta);
  }

  // 1. Intro Card A: Title, Year, IMDb Rating, Runtime
  if (cfg.incInfo && meta) {
    const rating = meta.imdbRating ? `⭐ ${meta.imdbRating}/10` : "";
    const year = meta.releaseInfo || meta.year || "";
    const runtime = meta.runtime ? `• ${meta.runtime}` : "";
    introCards.push(`🎬 ${meta.name} (${year}) ${rating} ${runtime}`.trim());
  }

  // 2. Intro Card B: First 5 Cast Names
  if (cfg.incIntroCast && top5Actors.length > 0) {
    introCards.push(`🎭 Cast: ${top5Actors.map((a) => a.name).join(", ")}`);
  }

  // 3. Intro Cards C & D: Show / Movie Fun Facts
  if (cfg.incFacts) {
    const wdFacts = await fetchTitleWikidataFacts(imdbId);

    const startBits = [];
    if (type === "series" && tvShow?.premiered) {
      const net = tvShow.webChannel?.name || tvShow.network?.name;
      startBits.push(
        `Started ${formatReadableDate(tvShow.premiered)}${net ? ` on ${net}` : ""}`
      );
    } else if (wdFacts.startDate) {
      startBits.push(`Premiered ${formatReadableDate(wdFacts.startDate)}`);
    } else if (meta?.released) {
      startBits.push(`Released ${formatReadableDate(meta.released)}`);
    }

    if (Array.isArray(meta?.director) && meta.director.length) {
      startBits.push(`Dir: ${meta.director.slice(0, 2).join(", ")}`);
    } else if (Array.isArray(meta?.writer) && meta.writer.length) {
      startBits.push(`Created by ${meta.writer.slice(0, 2).join(", ")}`);
    }

    if (startBits.length > 0) {
      introCards.push(`💡 Fun Fact: ${startBits.join(" • ")}`);
    }

    const triviaBits = [];
    if (meta?.awards && !/^n\/a$/i.test(meta.awards.trim())) {
      triviaBits.push(meta.awards.trim());
    } else if (wdFacts.awards.length > 0) {
      triviaBits.push(`Won ${wdFacts.awards.slice(0, 2).join(", ")}`);
    }
    if (wdFacts.basedOn) {
      triviaBits.push(`Based on "${wdFacts.basedOn}"`);
    }
    if (wdFacts.location) {
      triviaBits.push(`Filmed in ${wdFacts.location}`);
    }

    if (triviaBits.length > 0) {
      const combined = triviaBits.join(" • ");
      introCards.push(
        `🏆 Trivia: ${combined.length > 135 ? combined.slice(0, 132) + "..." : combined}`
      );
    }
  }

  // 4. TVMaze Episodes
  let tvEpisodes = [];
  if (type === "series" && tvShow?.id && (cfg.incRecap || cfg.incRemaining)) {
    const eps = await fetchJson(`https://api.tvmaze.com/shows/${tvShow.id}/episodes`);
    if (Array.isArray(eps)) tvEpisodes = eps;
  }

  // 5. Show Status
  if (type === "series" && cfg.incStatus && tvShow?.status) {
    const badge =
      tvShow.status === "Ended"
        ? "🔴 Show Status: Ended / Cancelled"
        : tvShow.status === "Running"
        ? "🟢 Show Status: Running"
        : `🟡 Show Status: ${tvShow.status}`;
    introCards.push(badge);
  }

  // 6. Previous Episode Recap
  if (type === "series" && cfg.incRecap && season && episode > 1 && tvEpisodes.length > 0) {
    const prev = tvEpisodes.find(
      (e) => Number(e.season) === season && Number(e.number) === episode - 1
    );
    if (prev?.summary) {
      const clean = prev.summary.replace(/<[^>]+>/g, "").trim();
      const shortRecap = clean.length > 140 ? clean.slice(0, 137) + "..." : clean;
      introCards.push(`⏪ Previously (S${season}E${episode - 1}): ${shortRecap}`);
    }
  }

  // 7. Top 5 Cast Spotlights for Silent Gaps
  if (cfg.incCast && top5Actors.length > 0) {
    const spotlights = await buildTop5CastSpotlights(top5Actors, currentTitle, cfg.incFacts);
    castCards.push(...spotlights);
  }

  // 8. Outro Card: Remaining Seasons & Episodes
  if (type === "series" && cfg.incRemaining && season >= 1 && episode >= 1) {
    let episodeList = tvEpisodes
      .filter((e) => Number(e.season) >= 1 && Number(e.number) >= 1)
      .map((e) => ({ season: Number(e.season), number: Number(e.number) }));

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
        outroCards.push(`🏁 0 seasons and 0 episodes left (${statusNote})`);
      } else if (seasonsLeft > 0) {
        outroCards.push(
          `📺 Remaining: ${seasonsLeft} ${sWord} and ${episodesLeft} ${eWord} left (${currentSeasonLeft} left in S${season})`
        );
      } else {
        outroCards.push(
          `📺 Remaining: 0 seasons and ${episodesLeft} ${eWord} left (Final season)`
        );
      }
    }
  }

  return { introCards, castCards, outroCards };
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
          birthday: entry.person.birthday || "",
          country: entry.person.country?.name || "",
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
      birthday: "",
      country: "",
    }));
  }

  return actors;
}

async function buildTop5CastSpotlights(actors, currentTitle, includeFact) {
  const [tvmazeCreditsList, wdActorMap] = await Promise.all([
    Promise.all(
      actors.map((a) =>
        a.tvmazePersonId
          ? fetchJson(`https://api.tvmaze.com/people/${a.tvmazePersonId}/castcredits?embed=show`)
          : Promise.resolve([])
      )
    ),
    fetchActorsWikidataBatch(actors.map((a) => a.name)),
  ]);

  return actors.map((actor, idx) => {
    const projects = [];
    const seenProj = new Set();
    if (currentTitle) seenProj.add(currentTitle);

    const wdInfo = wdActorMap.get(actor.name.toLowerCase());
    if (wdInfo?.works) {
      for (const w of wdInfo.works) {
        const key = w.toLowerCase().trim();
        if (!key || seenProj.has(key)) continue;
        seenProj.add(key);
        projects.push(w);
        if (projects.length >= 3) break;
      }
    }

    const credits = Array.isArray(tvmazeCreditsList[idx]) ? tvmazeCreditsList[idx] : [];
    const sortedShows = credits
      .filter((c) => !c.self && c._embedded?.show?.name)
      .map((c) => ({
        name: c._embedded.show.name,
        rating: Number(c._embedded.show.rating?.average || 0),
      }))
      .sort((a, b) => b.rating - a.rating);

    for (const s of sortedShows) {
      const key = s.name.toLowerCase().trim();
      if (!key || seenProj.has(key)) continue;
      seenProj.add(key);
      projects.push(s.name);
      if (projects.length >= 3) break;
    }

    let header = `🎭 ${actor.name}`;
    if (actor.character) header += ` (${actor.character})`;

    if (includeFact) {
      const birthYear = (wdInfo?.dob || actor.birthday || "").slice(0, 4);
      const place = wdInfo?.pob || actor.country || "";
      if (place && birthYear) {
        header += ` • ${place}, ${birthYear}`;
      } else if (wdInfo?.award) {
        header += ` • ${wdInfo.award}`;
      } else if (birthYear) {
        header += ` • b. ${birthYear}`;
      }
    }

    if (projects.length > 0) {
      return `${header}\n🎬 Known for: ${projects.slice(0, 3).join(", ")}`;
    }
    return header;
  });
}

// ---------------- WIKIDATA HELPERS (KEYLESS) ----------------

async function fetchTitleWikidataFacts(imdbId) {
  const result = { startDate: "", location: "", basedOn: "", awards: [] };
  try {
    const sparql = `SELECT ?pubDate ?startDate ?locationLabel ?basedOnLabel ?awardLabel WHERE {
      ?item wdt:P345 "${imdbId}".
      OPTIONAL { ?item wdt:P577 ?pubDate. }
      OPTIONAL { ?item wdt:P580 ?startDate. }
      OPTIONAL { ?item wdt:P915 ?location. }
      OPTIONAL { ?item wdt:P144 ?basedOn. }
      OPTIONAL { ?item wdt:P166 ?award. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    } LIMIT 8`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "SubsExtendedWorker/1.7 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(3500),
      }
    );
    if (!res.ok) return result;
    const data = await res.json();
    const rows = data.results?.bindings || [];

    const awardSet = new Set();
    for (const r of rows) {
      if (!result.startDate && r.startDate?.value) result.startDate = r.startDate.value;
      if (!result.startDate && r.pubDate?.value) result.startDate = r.pubDate.value;
      if (!result.location && r.locationLabel?.value && !/^Q\d+$/.test(r.locationLabel.value)) {
        result.location = r.locationLabel.value;
      }
      if (!result.basedOn && r.basedOnLabel?.value && !/^Q\d+$/.test(r.basedOnLabel.value)) {
        result.basedOn = r.basedOnLabel.value;
      }
      if (r.awardLabel?.value && !/^Q\d+$/.test(r.awardLabel.value)) {
        awardSet.add(r.awardLabel.value);
      }
    }
    result.awards = Array.from(awardSet);
  } catch {}
  return result;
}

async function fetchActorsWikidataBatch(actorNames) {
  const map = new Map();
  if (!actorNames.length) return map;

  try {
    const escapedValues = actorNames
      .map((n) => `"${n.replace(/["\\]/g, "")}"@en`)
      .join(" ");

    const sparql = `SELECT ?actorName ?dob ?pobLabel ?workLabel ?awardLabel WHERE {
      VALUES ?actorName { ${escapedValues} }
      ?actor rdfs:label ?actorName;
             wdt:P31 wd:Q5;
             wdt:P106 ?occ.
      VALUES ?occ { wd:Q33999 wd:Q10800557 wd:Q10798782 }
      OPTIONAL { ?actor wdt:P569 ?dob. }
      OPTIONAL { ?actor wdt:P19 ?pob. }
      OPTIONAL { ?actor wdt:P800 ?work. }
      OPTIONAL { ?actor wdt:P166 ?award. }
      SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
    } LIMIT 50`;

    const res = await fetch(
      `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,
      {
        headers: {
          Accept: "application/sparql-results+json",
          "User-Agent": "SubsExtendedWorker/1.7 (Stremio Addon)",
        },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return map;
    const data = await res.json();
    const rows = data.results?.bindings || [];

    for (const r of rows) {
      const rawName = r.actorName?.value;
      if (!rawName) continue;
      const key = rawName.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { dob: "", pob: "", works: [], award: "" });
      }
      const entry = map.get(key);
      if (!entry.dob && r.dob?.value) entry.dob = r.dob.value;
      if (!entry.pob && r.pobLabel?.value && !/^Q\d+$/.test(r.pobLabel.value)) {
        entry.pob = r.pobLabel.value;
      }
      if (r.workLabel?.value && !/^Q\d+$/.test(r.workLabel.value)) {
        if (!entry.works.includes(r.workLabel.value)) {
          entry.works.push(r.workLabel.value);
        }
      }
      if (!entry.award && r.awardLabel?.value && !/^Q\d+$/.test(r.awardLabel.value)) {
        entry.award = r.awardLabel.value;
      }
    }
  } catch {}

  return map;
}

async function fetchJson(url) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "SubsExtendedWorker/1.7" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ---------------- CONFIGURATION UI ----------------

function getConfigHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Detailed Subs — Config</title>
<style>
  :root { --bg: #0f101a; --card: #191b2a; --accent: #f59e0b; --text: #f3f4f6; --muted: #9ca3af; --border: #2a2d43; }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: var(--bg); color: var(--text); margin: 0; padding: 24px 16px; display: flex; justify-content: center; }
  .wrap { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 24px; box-shadow: 0 12px 40px rgba(0,0,0,0.45); }
  .brand { display: flex; align-items: center; gap: 14px; margin-bottom: 16px; }
  .brand img { width: 52px; height: 52px; border-radius: 12px; object-fit: cover; border: 1px solid var(--border); background: #10121e; }
  h1 { margin: 0 0 2px; font-size: 1.55rem; }
  h1 span { color: var(--accent); }
  .sub { color: var(--muted); font-size: 0.86rem; }
  .section { font-size: 0.75rem; font-weight: 700; letter-spacing: 0.08em; color: #34d399; margin: 20px 0 10px; text-transform: uppercase; }
  .section.exc { color: #f87171; }
  label.field { display: block; margin-bottom: 12px; font-size: 0.88rem; color: var(--muted); }
  input[type="text"], input[type="password"], select {
    width: 100%; margin-top: 6px; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); background: #10121e; color: var(--text); font-size: 0.95rem;
  }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .chk { display: flex; align-items: center; gap: 10px; padding: 7px 0; cursor: pointer; font-size: 0.95rem; }
  .chk input { width: 18px; height: 18px; accent-color: var(--accent); cursor: pointer; }
  .preview { background: #090a10; border: 1px solid var(--border); border-radius: 10px; padding: 14px; text-align: center; margin: 16px 0; font-size: 0.86rem; line-height: 1.55; }
  .btn { width: 100%; padding: 13px; border: none; border-radius: 10px; font-size: 1rem; font-weight: 700; cursor: pointer; margin-top: 10px; }
  .btn-primary { background: var(--accent); color: #111; }
  .btn-secondary { background: #262940; color: var(--text); }
  .hint { font-size: 0.78rem; color: var(--muted); margin-top: 4px; }
  a { color: var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <div class="brand">
    <img src="${ADDON_LOGO_URL}" alt="Detailed Subs Logo" onerror="this.style.display='none'" />
    <div>
      <h1>Detailed <span>Subs</span></h1>
      <div class="sub">OpenSubtitles v3 + Optional Wyzie (1,000/day) & SubDL (2,000/day)</div>
    </div>
  </div>

  <label class="field">Custom Addon Name
    <input type="text" id="name" value="Detailed Subs" placeholder="e.g. Detailed Subs" />
  </label>

  <div class="row">
    <label class="field">Wyzie Key (Optional)
      <input type="password" id="wyzieKey" placeholder="1,000 req/day free" />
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

  <label class="field">SDH (Hearing Impaired) Preference
    <select id="sdh">
      <option value="prioritize" selected>Prioritize SDH</option>
      <option value="only">Only SDH</option>
      <option value="exclude">Exclude SDH</option>
    </select>
  </label>

  <div class="preview">
    🎬 Shrinking (2023–) ⭐ 8.1/10<br/>
    🎭 Cast: Jason Segel, Harrison Ford, Jessica Williams...<br/>
    💡 Fun Fact: Started Jan 27, 2023 on Apple TV+<br/>
    📺 Remaining: 2 seasons and 28 episodes left
  </div>

  <div class="section">Include in Subtitles</div>
  <label class="chk"><input type="checkbox" id="incInfo" checked /> Opening Info Card (Title, Year, IMDb Rating, Runtime)</label>
  <label class="chk"><input type="checkbox" id="incIntroCast" checked /> Opening Cast List (Top 5 Cast Names at Start)</label>
  <label class="chk"><input type="checkbox" id="incFacts" checked /> Show & Cast Fun Facts (Start date, Awards, Trivia & Actor info)</label>
  <label class="chk"><input type="checkbox" id="incCast" checked /> Top 5 Cast Spotlights & Popular Projects (in silent gaps)</label>
  <label class="chk"><input type="checkbox" id="incStatus" checked /> Show Status (Cancelled / Ended / Running)</label>
  <label class="chk"><input type="checkbox" id="incRecap" checked /> Previous Episode Recap</label>
  <label class="chk"><input type="checkbox" id="incRemaining" checked /> Remaining Seasons & Episodes (at end of episode)</label>
  <label class="chk"><input type="checkbox" id="incSongs" checked /> Highlight Music / Song Cues (🎵 at timestamp)</label>

  <div class="section exc">Exclude / Clean</div>
  <label class="chk"><input type="checkbox" id="excAds" checked /> Advertising & Watermarks</label>
  <label class="chk"><input type="checkbox" id="excWeird" checked /> Strange Characters & HTML Tags</label>
  <label class="chk"><input type="checkbox" id="excLyrics" /> Song Lyrics</label>

  <button class="btn btn-primary" onclick="install()">Install in Stremio</button>
  <button class="btn btn-secondary" onclick="copyUrl()">Copy Manifest URL</button>
</div>

<script>
  var ORIGIN = "${origin}";
  function buildUrl(protocol) {
    var cfg = {
      name: document.getElementById("name").value.trim() || "Detailed Subs",
      wyzieKey: document.getElementById("wyzieKey").value.trim(),
      subdlKey: document.getElementById("subdlKey").value.trim(),
      lang: document.getElementById("lang").value,
      sdh: document.getElementById("sdh").value,
      limit: Number(document.getElementById("limit").value),
      incInfo: document.getElementById("incInfo").checked,
      incIntroCast: document.getElementById("incIntroCast").checked,
      incFacts: document.getElementById("incFacts").checked,
      incCast: document.getElementById("incCast").checked,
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
