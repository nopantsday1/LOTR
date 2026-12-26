import { CIVS, DEFAULT_ELO, TEAMID_MAP } from "../core/constants.js";
import { LOCAL_SANDBOX } from "../core/config.js";
import {
  REJECT_NO_RESULT,
  REJECT_NO_TEAMS,
  feedMatchMeta,
  lobbyAllowed,
  softRejectionReason
} from "../core/matchRules.js";
import { isForceIncluded } from "../data/matchOverrides.js";
import { state } from "../core/state.js";
import {
  civElo,
  overallElo,
} from "../elo/elo.js";
import { firestoreApi as fb } from "../data/firebase.js";
import { buildCommunityIdSet, buildProfileMap } from "./aoeApi.js";
import { fetchMatchesJson } from "./matchesService.js";

const POLL_INTERVAL_MS = 5 * 60 * 1000;
const EVIL_POSITIONS = new Set(["p1", "p2", "p3", "p4"]);
const GOOD_POSITIONS = new Set(["p5", "p6", "p7", "p8"]);
const POSITION_ORDER = CIVS.map(civ => civ.id);

let importPromise = null;
let pollTimer = null;

export function startAutoMatchImport() {
  if (LOCAL_SANDBOX || pollTimer) return;

  window.addEventListener("lotr:dataChanged", () => {
    importNewMatches().catch(error => console.warn("[match import]", error));
  }, { once: true });

  window.setTimeout(() => {
    importNewMatches().catch(error => console.warn("[match import]", error));
  }, 5000);

  pollTimer = window.setInterval(() => {
    importNewMatches().catch(error => console.warn("[match import]", error));
  }, POLL_INTERVAL_MS);
}

export function importNewMatches() {
  if (LOCAL_SANDBOX) {
    return Promise.resolve({ added: 0, skipped: true });
  }
  if (importPromise) return importPromise;

  importPromise = runImport().finally(() => {
    importPromise = null;
  });
  return importPromise;
}

async function runImport() {
  if (!state.db || !state.players.length) {
    return { added: 0, waiting: true };
  }

  const data = await fetchMatchesJson();
  const matches = (data.matches || [])
    .slice()
    .sort((a, b) => matchTimestamp(a) - matchTimestamp(b));
  const known = new Set(
    (state.fullHistory || [])
      .flatMap(match => [match.id, match.gameId])
      .filter(Boolean)
      .map(String)
  );
  const identityPlayers = state.playerDatasets.original?.length
    ? state.playerDatasets.original
    : state.players;
  const communityIds = buildCommunityIdSet(identityPlayers);
  const profileMap = buildProfileMap(identityPlayers);
  const normalizedMatches = matches
    .map(rawMatch => normalizeMatch(rawMatch, communityIds, profileMap))
    .filter(Boolean);
  const previewAdded = mergeFeedMatchesIntoState(normalizedMatches, known);
  let added = 0;
  let writeError = null;

  for (const normalized of normalizedMatches) {
    if (known.has(normalized.gameId)) continue;

    try {
      if (await recordMatch(normalized)) {
        known.add(normalized.gameId);
        added += 1;
      }
    } catch (error) {
      writeError = error;
      console.warn("[match import] Firebase write failed", error);
      break;
    }
  }

  return {
    added,
    previewAdded,
    writeError,
    checked: matches.length,
    feedUpdatedAt: Number(data.updated || 0) * 1000 || null,
  };
}

// Classifies the whole generated feed without writing anything, so the admin
// panel can show which games were discarded and why.
export async function classifyFeedMatches() {
  const data = await fetchMatchesJson();
  const identityPlayers = state.playerDatasets.original?.length
    ? state.playerDatasets.original
    : state.players;
  const communityIds = buildCommunityIdSet(identityPlayers);
  const profileMap = buildProfileMap(identityPlayers);
  const known = new Set(
    (state.fullHistory || [])
      .flatMap(match => [match.id, match.gameId])
      .filter(Boolean)
      .map(String)
  );

  return (data.matches || [])
    .map(rawMatch => {
      const classified = classifyMatch(rawMatch, communityIds, profileMap);
      return {
        ...classified,
        inHistory: known.has(classified.gameId),
        timestamp: matchTimestamp(rawMatch)
      };
    })
    .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
}

function mergeFeedMatchesIntoState(matches, known) {
  const previewMatches = matches
    .filter(match => !known.has(match.gameId))
    .map(match => {
      const evilTotal = teamTotal(match.evilAssign);
      const goodTotal = teamTotal(match.goodAssign);

      return {
        id: match.gameId,
        date: new Date(match.timestamp).toLocaleDateString("en-CA"),
        winner: match.winner,
        evilTotal,
        goodTotal,
        gap: Math.abs(evilTotal - goodTotal),
        timestamp: match.timestamp,
        source: "feed",
        gameId: match.gameId,
        duration: match.duration,
        mapName: match.mapName,
        ...scenarioField(match),
        evilAssign: serializeAssignments(match.evilAssign),
        goodAssign: serializeAssignments(match.goodAssign),
      };
    });

  if (!previewMatches.length) return 0;

  const byGameId = new Map();
  for (const match of [...previewMatches, ...(state.fullHistory || [])]) {
    byGameId.set(String(match.gameId || match.id), match);
  }

  state.fullHistory = [...byGameId.values()]
    .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  state.history = state.fullHistory.slice(0, 100);
  window.dispatchEvent(new CustomEvent("lotr:dataChanged"));

  return previewMatches.length;
}

function normalizeMatch(rawMatch, communityIds, profileMap) {
  return classifyMatch(rawMatch, communityIds, profileMap).match;
}

// Returns the normalized match plus, when it was dropped, the gate that dropped
// it. The admin panel uses the reason to explain what is being discarded and to
// offer a one-click override.
export function classifyMatch(rawMatch, communityIds, profileMap) {
  const base = feedMatchMeta(rawMatch, communityIds);
  const { gameId, members, duration } = base;
  const forced = gameId ? isForceIncluded(gameId) : false;
  // A light roster instead of the raw members: the admin panel shows who was in
  // a discarded game, which is the thing worth knowing before including it.
  const roster = members.map(member => {
    const profileId = Number(member.profile_id);
    const player = profileMap[profileId] || null;
    const civId = positionFor(member);
    return {
      profileId,
      name: player?.name || member.name || `Player ${profileId}`,
      isCommunity: Boolean(player),
      civName: CIVS.find(civ => civ.id === civId)?.name || ""
    };
  });
  const meta = { ...base, members: undefined, roster, forced };
  const reject = reason => ({ ...meta, match: null, rejectedFor: reason });

  // An explicit admin include bypasses the soft gates, but cannot manufacture a
  // result or teams that the feed never reported.
  const softReason = softRejectionReason(base, forced);
  if (softReason) return reject(softReason);

  const hasPositions = members.some(member => positionFor(member));
  const isEvil = member => {
    const position = positionFor(member);
    return hasPositions
      ? EVIL_POSITIONS.has(position)
      : Number(member.teamid) >= 5 && Number(member.teamid) <= 8;
  };
  const isGood = member => {
    const position = positionFor(member);
    return hasPositions
      ? GOOD_POSITIONS.has(position)
      : Number(member.teamid) >= 9 && Number(member.teamid) <= 12;
  };
  const evilMembers = members.filter(isEvil).sort(comparePositions);
  const goodMembers = members.filter(isGood).sort(comparePositions);
  if (!evilMembers.length || !goodMembers.length) return reject(REJECT_NO_TEAMS);

  const evilWins = evilMembers.filter(member => Number(member.resulttype) === 1).length;
  const goodWins = goodMembers.filter(member => Number(member.resulttype) === 1).length;
  if (!evilWins && !goodWins) return reject(REJECT_NO_RESULT);

  return {
    ...meta,
    rejectedFor: null,
    match: {
      gameId,
      winner: evilWins > goodWins ? "evil" : "good",
      timestamp: matchTimestamp(rawMatch) || Date.now(),
      duration,
      mapName: rawMatch.description || rawMatch.mapname || "LOTR Match",
      // The scenario file, e.g. "The_Hobbit_V1,2c Legacy.aoe2scenario". Empty
      // for games the scraper saw before it recorded scenarios.
      scenario: String(rawMatch.scenario || "").trim(),
      evilAssign: evilMembers.map(member => buildAssignment(member, profileMap)),
      goodAssign: goodMembers.map(member => buildAssignment(member, profileMap)),
    }
  };
}

async function recordMatch(match) {
  const historyRef = fb.doc(state.db, "history", match.gameId);
  const sourcePlayers = state.playerDatasets.original?.length
    ? state.playerDatasets.original
    : state.players;
  const playersById = new Map(
    sourcePlayers.map(player => [String(player.id), player])
  );
  let recorded = false;

  await fb.runTransaction(state.db, async transaction => {
    const existing = await transaction.get(historyRef);
    if (existing.exists()) return;

    const ratedMatch = {
      ...match,
      evilAssign: refreshAssignments(match.evilAssign, playersById),
      goodAssign: refreshAssignments(match.goodAssign, playersById),
    };
    const evilTotal = teamTotal(ratedMatch.evilAssign);
    const goodTotal = teamTotal(ratedMatch.goodAssign);

    transaction.set(historyRef, {
      date: new Date(match.timestamp).toLocaleDateString("en-CA"),
      winner: match.winner,
      evilTotal,
      goodTotal,
      gap: Math.abs(evilTotal - goodTotal),
      timestamp: match.timestamp,
      source: "auto",
      gameId: match.gameId,
      duration: match.duration,
      mapName: match.mapName,
      ...scenarioField(match),
      evilAssign: serializeAssignments(ratedMatch.evilAssign),
      goodAssign: serializeAssignments(ratedMatch.goodAssign),
    });

    recorded = true;
  });

  return recorded;
}

// Only written when known, so older documents and new ones without a scenario
// look the same: the field is simply absent.
function scenarioField(match) {
  return match.scenario ? { scenario: match.scenario } : {};
}

function refreshAssignments(assignments, playersById) {
  return assignments.map(assignment => {
    const player = playersById.get(String(assignment.playerId || ""));
    return {
      ...assignment,
      effElo: player
        ? (assignment.civId ? civElo(player, assignment.civId) : overallElo(player))
        : DEFAULT_ELO,
    };
  });
}

function serializeAssignments(assignments) {
  return assignments.map(assignment => ({
    name: assignment.name,
    civId: assignment.civId || "",
    civName: assignment.civName || "",
    effElo: assignment.effElo,
    isCommunity: assignment.isCommunity,
    profileId: assignment.profileId,
  }));
}

function buildAssignment(member, profileMap) {
  const profileId = String(member.profile_id || "");
  const player = profileMap[Number(member.profile_id)] || null;
  const civId = positionFor(member);

  return {
    name: player?.name || member.name || `Player ${profileId}`,
    playerId: player?.id ? String(player.id) : null,
    profileId,
    civId,
    civName: CIVS.find(civ => civ.id === civId)?.name || "",
    effElo: player
      ? (civId ? civElo(player, civId) : overallElo(player))
      : DEFAULT_ELO,
    isCommunity: Boolean(player || member.is_community),
  };
}

function positionFor(member) {
  const direct = String(member.civ_position || "").toLowerCase();
  if (POSITION_ORDER.includes(direct)) return direct;
  return TEAMID_MAP[Number(member.teamid)] || null;
}

function comparePositions(a, b) {
  return POSITION_ORDER.indexOf(positionFor(a)) - POSITION_ORDER.indexOf(positionFor(b));
}

function teamTotal(assignments) {
  return assignments.reduce((sum, assignment) => sum + assignment.effElo, 0);
}

function matchTimestamp(match) {
  return Number(match.completiontime || match.startgametime || 0) * 1000;
}

// Players who appear in LOTR games but are not on the roster.
//
// Adding someone normally means hunting for their AoE2 profile ID on an
// external site. Every match in the feed already carries the profile ID and
// alias of everyone who played, so the people worth adding can simply be listed
// -- most frequent first, since a stranger who keeps turning up in community
// games is exactly who the roster is missing.
export async function findUnknownPlayersInFeed() {
  const data = await fetchMatchesJson();
  const identityPlayers = state.playerDatasets.original?.length
    ? state.playerDatasets.original
    : state.players;
  const known = buildCommunityIdSet(identityPlayers);
  const seen = new Map();

  for (const rawMatch of data.matches || []) {
    // Only games that pass the lobby-name rule; otherwise this fills up with
    // strangers from unrelated Diplomacy lobbies.
    if (!lobbyAllowed(rawMatch)) continue;

    const timestamp = matchTimestamp(rawMatch);
    const lobbyName = String(rawMatch.description || "").trim();
    const members =
      rawMatch.matchhistorymember || rawMatch.matchhistoryreportresults || [];

    for (const member of members) {
      const profileId = Number(member.profile_id);
      if (!Number.isFinite(profileId) || known.has(profileId)) continue;

      const entry = seen.get(profileId) || {
        profileId,
        name: "",
        games: 0,
        lastSeen: 0,
        lobbies: new Set()
      };
      entry.games += 1;
      if (lobbyName) entry.lobbies.add(lobbyName);
      // Keep the most recent alias: names change, and the newest is likeliest
      // to be what people call them now.
      if (timestamp >= entry.lastSeen) {
        entry.lastSeen = timestamp;
        if (member.name) entry.name = member.name;
      }
      seen.set(profileId, entry);
    }
  }

  return [...seen.values()]
    .map(entry => ({
      ...entry,
      lobbies: [...entry.lobbies].slice(0, 3),
      // The scraper resolves aliases from the AoE2 API; when that lookup fails
      // it falls back to this placeholder, which is not a real name.
      hasRealName: Boolean(entry.name) && !/^Player \d+$/.test(entry.name)
    }))
    .sort((a, b) => b.games - a.games || b.lastSeen - a.lastSeen);
}
