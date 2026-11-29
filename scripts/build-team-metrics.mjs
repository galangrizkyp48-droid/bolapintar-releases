#!/usr/bin/env node
/**
 * BolaPintar v3 Automated Data Collector (Zero-Cost, Zero-API-Key, Runs on GitHub Actions every 6h)
 * Collects:
 *   1. ESPN Core API per-team metrics: real Opta xG (avgExpectedGoals), xGA (avgExpectedGoalsConceded),
 *      homeGoals, awayGoals, shotsOnTarget, totalShots, shotsFaced, bigChanceCreated, cleanSheet
 *      (with strict sanity checks to reject corrupted feeds like anomalous MLS xG).
 *   2. ClubElo official daily cross-league ratings (api.clubelo.com) for UCL/UEL/FA Cup/domestic strength.
 *   3. Official Fantasy Premier League (FPL) player injury & availability feed for Premier League teams.
 * Outputs a single compact JSON file (~40-70 KB) fetched once by the mobile app (zero lag!).
 */

import fs from 'node:fs';
import path from 'node:path';

const TARGET_LEAGUES = [
  'eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1',
  'uefa.champions', 'uefa.europa', 'uefa.europa.conf',
  'eng.2', 'esp.2', 'ita.2', 'ger.2', 'fra.2',
  'ned.1', 'por.1', 'tur.1', 'sco.1', 'bel.1', 'gre.1', 'sui.1', 'aut.1', 'den.1', 'nor.1', 'swe.1',
  'usa.1', 'mex.1', 'bra.1', 'ksa.1', 'aus.1', 'jpn.1',
];

const UA = 'BolaPintar-MetricsWorker/3.0 (+https://github.com/galangrizkyp48-droid/bolapintar-releases)';

function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(fc|cf|sc|ac|as|afc|cfc|ssc|rcd|ud|cd|ca|sd|sv|vfl|vfb|tsg|rb|sk|fk|bk|ik|if|club|de|la|el|los|las|real|sporting|atletico|athletic|united|city|town|rovers|wanderers|albion|hotspur)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function fetchJson(url, timeoutMs = 9000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchText(url, timeoutMs = 10000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function runPool(items, concurrency, fn) {
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      try {
        results[i] = await fn(items[i], i);
      } catch {
        results[i] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// 1. Collect ClubElo daily ratings (http://api.clubelo.com/YYYY-MM-DD)
async function collectClubElo() {
  const today = new Date().toISOString().slice(0, 10);
  let csv = await fetchText(`http://api.clubelo.com/${today}`, 10000);
  if (!csv || csv.length < 200) {
    const yest = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    csv = await fetchText(`http://api.clubelo.com/${yest}`, 10000);
  }
  const byNorm = {};
  const byExact = {};
  if (!csv) return { byNorm, byExact, count: 0 };

  const lines = csv.split(/\r?\n/).slice(1);
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split(',');
    // Rank,Club,Country,Level,Elo,From,To
    if (cols.length < 5) continue;
    const club = cols[1].trim();
    const elo = Math.round(Number(cols[4]));
    if (!club || !Number.isFinite(elo) || elo < 900 || elo > 2300) continue;
    byExact[club.toLowerCase()] = elo;
    const norm = normalizeName(club);
    if (norm && (!byNorm[norm] || elo > byNorm[norm])) {
      byNorm[norm] = elo;
    }
  }
  return { byNorm, byExact, count: Object.keys(byExact).length };
}

// 2. Collect Official Fantasy Premier League (FPL) key injuries & availability
async function collectFplInjuries() {
  const data = await fetchJson('https://fantasy.premierleague.com/api/bootstrap-static/', 12000);
  if (!data || !Array.isArray(data.teams) || !Array.isArray(data.elements)) return {};

  const teamNameById = new Map();
  for (const t of data.teams) {
    teamNameById.set(t.id, t.name);
  }

  // Keep only genuinely impactful squad members (selected_by_percent >= 2.0 OR minutes >= 180) who are injured/suspended/doubtful
  const byNormTeam = {};
  for (const p of data.elements) {
    if (p.status === 'a') continue;
    const chance = p.chance_of_playing_next_round === null || p.chance_of_playing_next_round === undefined
      ? (p.status === 'i' || p.status === 's' || p.status === 'u' ? 0 : 50)
      : Number(p.chance_of_playing_next_round);
    if (chance > 75) continue;
    const importance = Number(p.minutes || 0) + Number(p.selected_by_percent || 0) * 30;
    if (importance < 90 && Number(p.now_cost || 0) < 55) continue;

    const tName = teamNameById.get(p.team);
    if (!tName) continue;
    const key = normalizeName(tName);
    if (!byNormTeam[key]) byNormTeam[key] = [];
    byNormTeam[key].push({
      name: String(p.web_name || p.second_name || 'Pemain'),
      status: p.status === 's' ? 'Skorsing' : p.status === 'd' ? 'Diragukan' : 'Cedera',
      chance,
      news: String(p.news || '').slice(0, 80),
      imp: importance,
    });
  }

  const clean = {};
  for (const [k, arr] of Object.entries(byNormTeam)) {
    arr.sort((a, b) => a.chance - b.chance || b.imp - a.imp);
    clean[k] = arr.slice(0, 4).map(({ name, status, chance, news }) => ({ name, status, chance, news }));
  }
  return clean;
}

// 3. Collect ESPN Core API per-team metrics (xG, xGA, home/away goals, shots, big chances, clean sheets)
async function collectEspnMetrics(clubElo) {
  const teams = {}; // key: `${leagueSlug}:${teamId}`
  const domesticByTeamId = {}; // key: teamId -> strongest domestic league metrics (for UCL/FA Cup fallback!)
  let xgLeagueCount = 0;
  let teamCount = 0;

  await runPool(TARGET_LEAGUES, 6, async (slug) => {
    const stData = await fetchJson(`https://site.api.espn.com/apis/v2/sports/soccer/${slug}/standings`, 10000);
    if (!stData || !Array.isArray(stData.children)) return;

    const entries = [];
    let seasonYear = new Date().getFullYear();
    for (const ch of stData.children) {
      if (ch?.standings?.season) seasonYear = Number(ch.standings.season);
      for (const e of ch?.standings?.entries || []) {
        if (e?.team?.id) entries.push(e);
      }
    }
    if (entries.length === 0) return;

    const isCup = slug.startsWith('uefa.') || slug.includes('cup') || slug.includes('fa');
    let leagueHasXg = false;

    await runPool(entries, 6, async (entry) => {
      const tid = String(entry.team.id);
      const teamName = String(entry.team.displayName || entry.team.name || '');
      const statsMap = {};
      for (const s of entry.stats || []) {
        if (s?.name && typeof s.value === 'number') statsMap[s.name] = s.value;
      }
      const gp = statsMap.gamesPlayed || 0;
      const gf = statsMap.pointsFor || 0;
      const ga = statsMap.pointsAgainst || 0;
      const pts = statsMap.points || 0;
      const rank = statsMap.rank || 10;

      // Match ClubElo rating by exact or normalized name
      const exactKey = teamName.toLowerCase();
      const normKey = normalizeName(teamName);
      let elo = clubElo.byExact[exactKey] ?? clubElo.byNorm[normKey];
      if (!elo && entry.team.shortDisplayName) {
        const sn = String(entry.team.shortDisplayName).toLowerCase();
        elo = clubElo.byExact[sn] ?? clubElo.byNorm[normalizeName(sn)];
      }

      // Fetch ESPN Core team statistics (112 metrics including Opta xG, xGA, home/away goals, SoT!)
      const core = await fetchJson(
        `https://sports.core.api.espn.com/v2/sports/soccer/leagues/${slug}/seasons/${seasonYear}/types/1/teams/${tid}/statistics`,
        9000
      );
      const coreStats = {};
      for (const cat of core?.splits?.categories || []) {
        for (const s of cat?.stats || []) {
          if (s?.name && typeof s.value === 'number' && Number.isFinite(s.value)) {
            coreStats[s.name] = s.value;
          }
        }
      }

      const avgG = gp > 0 ? gf / gp : (coreStats.avgGoals || 0);
      const avgGA = gp > 0 ? ga / gp : (coreStats.avgGoalsConceded || 0);

      // Strict Sanity Guard for xG / xGA (rejects broken feeds like MLS xG=3.67/xGA=4.75!)
      const rawXg = coreStats.avgExpectedGoals || 0;
      const rawXga = coreStats.avgExpectedGoalsConceded || 0;
      const xgValid =
        rawXg >= 0.35 &&
        rawXg <= 3.35 &&
        rawXga >= 0.30 &&
        rawXga <= 3.20 &&
        (gp < 3 || (Math.abs(rawXg - avgG) <= 1.20 && Math.abs(rawXga - avgGA) <= 1.20));
      if (xgValid) leagueHasXg = true;

      const homeGoals = coreStats.homeGoals !== undefined ? Math.round(coreStats.homeGoals) : undefined;
      const awayGoals = coreStats.awayGoals !== undefined ? Math.round(coreStats.awayGoals) : undefined;
      const shotsOnTarget = coreStats.shotsOnTarget !== undefined ? Math.round(coreStats.shotsOnTarget) : undefined;
      const totalShots = coreStats.totalShots !== undefined ? Math.round(coreStats.totalShots) : undefined;
      const shotsFaced = coreStats.shotsFaced !== undefined ? Math.round(coreStats.shotsFaced) : undefined;
      const bigChances = coreStats.bigChanceCreated !== undefined ? Math.round(coreStats.bigChanceCreated) : undefined;
      const cleanSheets = coreStats.cleanSheet !== undefined ? Math.round(coreStats.cleanSheet) : undefined;

      const rec = {
        n: teamName,
        gp,
        gf,
        ga,
        pts,
        rk: rank,
        ...(xgValid ? { xg: Number(rawXg.toFixed(2)), xga: Number(rawXga.toFixed(2)) } : {}),
        ...(homeGoals !== undefined && awayGoals !== undefined && gp >= 4 ? { hg: homeGoals, ag: awayGoals } : {}),
        ...(shotsOnTarget !== undefined && gp >= 3 ? { sot: Number((shotsOnTarget / gp).toFixed(2)) } : {}),
        ...(totalShots !== undefined && gp >= 3 ? { sh: Number((totalShots / gp).toFixed(1)) } : {}),
        ...(shotsFaced !== undefined && gp >= 3 ? { sf: Number((shotsFaced / gp).toFixed(1)) } : {}),
        ...(bigChances !== undefined && gp >= 3 ? { bc: Number((bigChances / gp).toFixed(2)) } : {}),
        ...(cleanSheets !== undefined && gp >= 3 ? { cs: cleanSheets } : {}),
        ...(elo ? { elo } : {}),
      };

      teams[`${slug}:${tid}`] = rec;
      teamCount++;

      // Save best domestic league metrics per teamId so UCL/UEL/FA Cup/Copa del Rey matches automatically inherit domestic strength!
      if (!isCup && gp >= 4) {
        const prevDom = domesticByTeamId[tid];
        if (!prevDom || (rec.xg && !prevDom.xg) || gp > prevDom.gp) {
          domesticByTeamId[tid] = { lg: slug, ...rec };
        }
      }
    });

    if (leagueHasXg) xgLeagueCount++;
  });

  return { teams, domesticByTeamId, xgLeagueCount, teamCount };
}

async function main() {
  const t0 = Date.now();
  console.log('[v3-worker] Collecting ClubElo + FPL Injuries + ESPN Core xG/Home-Away metrics...');
  const [clubElo, fplInjuries] = await Promise.all([collectClubElo(), collectFplInjuries()]);
  console.log(`[v3-worker] ClubElo=${clubElo.count} clubs | FPL injury teams=${Object.keys(fplInjuries).length}`);

  const { teams, domesticByTeamId, xgLeagueCount, teamCount } = await collectEspnMetrics(clubElo);
  console.log(`[v3-worker] ESPN teams=${teamCount} | Leagues with validated xG/xGA=${xgLeagueCount}`);

  const out = {
    version: 3,
    generatedAt: new Date().toISOString(),
    meta: {
      teamCount,
      xgLeagueCount,
      clubEloCount: clubElo.count,
      fplTeamsWithInjuries: Object.keys(fplInjuries).length,
    },
    teams,
    domesticByTeamId,
    clubEloByNorm: clubElo.byNorm,
    fplInjuries,
  };

  const outPath = process.argv[2] || path.resolve(process.cwd(), 'team_metrics.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out), 'utf8');
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`[v3-worker] Wrote ${outPath} (${kb} KB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((err) => {
  console.error('[v3-worker] Fatal error:', err);
  process.exit(1);
});
