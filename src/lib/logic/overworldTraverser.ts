/**
 * OverworldTraverser - Computes reachability for overworld regions and coordinates dungeon traversal.
 *
 * OVERVIEW:
 * The traverser determines which overworld regions are reachable given the player's current
 * inventory and settings. It orchestrates dungeon traversal by collecting portal entries and
 * processing dungeon exits that return to the overworld.
 *
 * TRAVERSAL APPROACH:
 *
 * 1. PORTAL DISCOVERY (partial mode): Before main traversal, discovers all dungeon portals
 *    reachable with full inventory via an all-items BFS. This ensures key contention logic
 *    applies even to regions the player can't currently reach. Discovered portals start with
 *    "unavailable" status and are upgraded by the main BFS when actually reachable.
 *
 * 2. BFS TRAVERSAL: Starting from Menu and Flute Sky, explores all reachable overworld
 *    regions via exits. Each exit is evaluated against the player's inventory to determine
 *    its status. Dungeon exits use the all-items evaluator for discovery (partial mode) but
 *    the real-inventory evaluator for status propagation.
 *
 * 3. DUNGEON COORDINATION: When a dungeon portal is found, it's collected into pendingDungeons.
 *    After overworld BFS stabilizes, DungeonTraverser is called for each dungeon with all
 *    discovered portals. Dungeon exits back to overworld update reachability and re-trigger BFS.
 *
 * 4. FIXED-POINT ITERATION: The process repeats until no new regions are discovered.
 *    Dungeons may unlock overworld regions that unlock new dungeon portals.
 *
 * KEY CONCEPTS:
 * - RegionReachability: Tracks status and linkState (link / bunny / superbunny) for each region
 * - Portal discovery: In partial mode, finds all potential portals before main traversal
 * - Entry status propagation: Portals inherit status from how they were reached
 * - Bunny state: Tracks whether player is a bunny (in Dark World without Moon Pearl)
 * - blockedExits: Exits that failed evaluation are re-checked when new regions unlock
 * - overworldKeyCost: Tracks keys used to reach overworld regions via dungeon exits
 * - Key/BK inference: Post-processing infers key accessibility for non-wild key modes
 *
 * PROTECTION MODES:
 * - partial: Assumes all items for key counting/discovery, uses actual inventory for final status
 * - dangerous: Uses actual inventory throughout (may miss key contention in unreachable areas)
 */

import { type RegionReachability, type ExitLogic, type GameState, type LinkState, type RegionLogic, type LogicStatus, type LogicRequirement } from "@/data/logic/logicTypes";
import type { LogicSet } from "./logicMapper";
import { RequirementEvaluator, type EvaluationContext, type StaticKeyRuntime } from "./requirementEvaluator";
import { staticKeyCandidates } from "./staticKeyLogic";
import { DungeonTraverser, type DungeonRegionState, type DungeonTraversalResult } from "./dungeonTraverser";
import { combineLinkStates, createAllItemsState, isBetterStatus, combineStatuses, minimumStatus, exitEntries } from "./logicHelpers";
import { DungeonsData } from "@/data/dungeonData";
import { entranceLocations } from "@/data/locationsData";
import { buildRegionMetadata, applyStandvertedState, type RegionMetadata } from "./regionsProvider";
import {
  BUNNY_EXEMPT_LOCATIONS,
  DOOR_PREFIX_TO_DUNGEON,
  PORTAL_TO_DUNGEON,
  SUPERBUNNY_BLOCKED_EXITS,
  SUPERBUNNY_CAVE_CLIMB,
  isPotteryKeyShuffle,
} from "./dungeonConstants";

interface OverworldTraverserContext {
  reachable: Map<string, RegionReachability>;
  queue: string[];
  // Exits pending re-evaluation, keyed "from|exitName". Contains exits that
  // evaluated "unavailable" AND exits that evaluated below "available" (ool /
  // possible) — both can improve later when a canReach target becomes
  // reachable, and must then be allowed to upgrade an already-reached
  // destination. Accessibility must never be downgraded, only upgraded.
  blockedExits: Map<string, { exitName: string; exit: ExitLogic[string]; from: string }>;
  pendingDungeons: Map<string, Map<string, { linkState: LinkState; status: LogicStatus; keyCost: number; oolReasons?: string[] }>>;
  // Track ALL discovered portals for each dungeon across all iterations
  // keyCost tracks how many keys were used to reach this portal (if reached via dungeon exit)
  allDiscoveredPortals: Map<string, Map<string, { linkState: LinkState; status: LogicStatus; keyCost: number; oolReasons?: string[] }>>;
  // Track key cost for overworld regions reached via dungeon exits
  // This maps overworld region name -> minimum keys used to reach it via any dungeon exit
  overworldKeyCost: Map<string, number>;
  // Latest region results of each dungeon's traversal. Glitched edges (e.g. HMG clips between dungeons)
  // let one dungeon's traversal reach another dungeon's rooms, so a room's status is the best over all
  // dungeons that reach it, not whichever traversal ran last.
  dungeonRegionResults: Map<string, Map<string, DungeonRegionState>>;
}

interface RouteSearchContext {
  reachable: Map<string, RegionReachability>;
  queue: string[];
  blockedExits: { exitName: string; exit: ExitLogic[string]; from: string }[];
}

const doorPrefixToDungeon = DOOR_PREFIX_TO_DUNGEON;
// Hoisted: these are iterated in hot per-location loops.
const DOOR_PREFIXES = Object.keys(DOOR_PREFIX_TO_DUNGEON);
const PORTAL_PREFIX_ENTRIES = Object.entries(PORTAL_TO_DUNGEON);
const HC_REGION_PREFIXES = ["Hyrule Castle ", "Hyrule Dungeon "];
/** Dungeons whose keys hybrid glitches places without logic (OWR Fill.py). */
const HMG_UNPLACED_KEY_DUNGEONS = ["toh", "sp"];

/** Reasons are kept for statuses that need explaining: sequence breaks (ool) and static key assumptions (possible). */
function keepsReasons(status: LogicStatus): boolean {
  return status === "ool" || status === "possible";
}

const otherBigKeyCache = new WeakMap<object, boolean>();
/** Whether a rule has an alternative using another dungeon's big key (HMG: Mire's big key in Hera and Swamp). */
function opensWithOtherBigKey(requirements: object): boolean {
  let result = otherBigKeyCache.get(requirements);
  if (result === undefined) {
    result = JSON.stringify(requirements).includes("otherBigKey|");
    otherBigKeyCache.set(requirements, result);
  }
  return result;
}

/**
 * Static key logic: anything the key engine can technically reach with what the player has is
 * obtainable but outside static logic, so it is raised to "ool". A technical "possible" only means the
 * keys must be spent in the right order (the technical pass uses actual keys and the big key as
 * marked, so no inference is involved).
 */
function mergeTechnicalKeyAccess(
  statuses: Record<string, LogicStatus>,
  reasons: Record<string, string[]>,
  technical: Record<string, LogicStatus>,
  technicalReasons: Record<string, string[]>,
): void {
  for (const [name, technicalStatus] of Object.entries(technical)) {
    const current = statuses[name] ?? "unavailable";
    if (current === "information" || technicalStatus === "information") continue;
    if (technicalStatus === "unavailable" || !isBetterStatus("ool", current)) continue;
    statuses[name] = "ool";
    reasons[name] = [...(technicalReasons[name] ?? []), "staticKeysOutOfLogic"];
  }
}

/** Merge two oolReasons arrays into a deduplicated string array, or undefined if both are empty. */
function mergeOolReasons(a?: string[], b?: string[]): string[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const set = new Set<string>([...(a ?? []), ...(b ?? [])]);
  return set.size > 0 ? Array.from(set) : undefined;
}

export class OverworldTraverser {
  private state: GameState;
  private logicSet: LogicSet;
  private regions: Record<string, RegionLogic>;
  private requirementEvaluator: RequirementEvaluator;
  private protection: "partial" | "dangerous";
  // For partial mode, we also need an all-items evaluator for discovery
  private allItemsEvaluator?: RequirementEvaluator;
  // Per-dungeon set of regions that are only reachable via big key doors
  private dungeonBigKeyGatedRegions: Map<string, Set<string>> = new Map();
  // Per-dungeon set of regions that are only reachable via small key doors
  private dungeonSmallKeyGatedRegions: Map<string, Set<string>> = new Map();
  // SK-gated regions another (unusable) entry reaches without keys — a key may be inside
  private dungeonSmallKeyAltAccessRegions: Map<string, Set<string>> = new Map();
  // Key-gated regions reachable without that key through out-of-logic exits (with their reasons)
  private dungeonBigKeyOolAccessRegions: Map<string, Map<string, string[]>> = new Map();
  private dungeonSmallKeyOolAccessRegions: Map<string, Map<string, string[]>> = new Map();
  // Each dungeon's first traversal computes the gated regions above on demand (only the key inference
  // passes that run need them: see fillKeyGating)
  private dungeonKeyGating: Map<string, DungeonTraversalResult["keyGating"]> = new Map();
  // Cache of DungeonTraverser instances reused across processPendingDungeons iterations.
  // State is immutable for this traverser's lifetime, so exit metadata + key caches
  // computed in the dungeon traverser's constructor can be reused.
  private dungeonTraverserCache: Map<string, DungeonTraverser> = new Map();

  // Whether the world state counts as "inverted" (player starts in DW)
  private readonly isInverted: boolean;
  // Whether any OWR setting is non-vanilla
  private isOwrActive: boolean = false;
  // Pre-computed metadata from the regions graph (shared with regionsProvider)
  private metadata: RegionMetadata;
  private canReachFromInProgress: Set<string> = new Set();
  // Route results cached once traversal has reached its fixed point (the
  // reachable map is frozen from then on, so canReachFrom answers are stable).
  // Never populated during traversal — statuses still evolve there.
  private routeResultCache: Map<string, LogicStatus> = new Map();
  private routeCacheEnabled = false;
  // Identity of the reachable map the cache was built against — a different
  // map (e.g. evaluateLocations called with a custom snapshot) invalidates it.
  private routeCacheForMap?: Map<string, RegionReachability>;
  // Results of the route search itself (source → target for a given starting link state). The search
  // builds its own reachability from the source, so it depends only on the game state and graph and can
  // be reused throughout traversal. Cleared when static key logic's assumed extra keys change.
  private routeSearchCache: Map<string, LogicStatus> = new Map();
  // Static key logic: set when the graph carries the static overlay (buildEffectiveRegions).
  private readonly staticKeyLogic: boolean;
  private readonly staticKeyRuntime: StaticKeyRuntime = { extraKeys: {} };
  // Memo: location name → region name (static key candidates)
  private locationRegion?: Map<string, string>;

  constructor(state: GameState, logicSet: LogicSet, metadataOrProtection?: RegionMetadata | "partial" | "dangerous", protection?: "partial" | "dangerous") {
    // Support legacy signature: (state, logicSet, protection?)
    let metadata: RegionMetadata | undefined;
    let resolvedProtection: "partial" | "dangerous" = "partial";
    if (typeof metadataOrProtection === "string") {
      resolvedProtection = metadataOrProtection;
    } else {
      metadata = metadataOrProtection;
      resolvedProtection = protection ?? "partial";
    }

    // Apply standverted state adjustments (tile flips for home area)
    this.state = applyStandvertedState(state);
    this.logicSet = logicSet;
    this.regions = logicSet.regions as Record<string, RegionLogic>;
    this.requirementEvaluator = new RequirementEvaluator(this.state, this.regions, { staticKeys: this.staticKeyRuntime });
    this.protection = resolvedProtection;
    this.isInverted = ["inverted", "inverted_1", "standverted"].includes(this.state.settings.worldState);

    // Build or use provided metadata
    this.metadata = metadata ?? buildRegionMetadata(this.regions);
    this.staticKeyLogic = this.metadata.staticTRVariant !== undefined;

    // In partial mode, create an all-items evaluator for discovering regions
    if (resolvedProtection === "partial") {
      const allItemsState = createAllItemsState(this.state);
      this.allItemsEvaluator = new RequirementEvaluator(allItemsState, this.regions, { staticKeys: this.staticKeyRuntime, assumeAllStaticKeys: true });
    }

    // OWR active flag
    this.isOwrActive = this.state.settings.owMixed ||
      this.state.settings.owLayout !== "vanilla" ||
      this.state.settings.owCrossed !== "none" ||
      this.state.settings.owWhirlpool ||
      this.state.settings.owFluteShuffle !== "vanilla";
  }

  // --- OWR helper methods ---

  /**
   * Get the effective world of an overworld tile, accounting for tile flips.
   * Vanilla: owid < 64 or owid >= 128 → "light", 64-127 → "dark".
   * Tile flip overrides come from state.overworld.tileWorlds.
   */
  private getEffectiveWorld(owid: number): "light" | "dark" {
    const override = this.state.overworld.tileWorlds[owid];
    if (override) return override;
    return (owid < 64 || owid >= 128) ? "light" : "dark";
  }

  /**
   * Get the vanilla world of an overworld tile (ignoring flips).
   */
  private getVanillaWorld(owid: number): "light" | "dark" {
    return (owid < 64 || owid >= 128) ? "light" : "dark";
  }

  /**
   * Determine if a tile-boundary edge crosses worlds.
   * - Unrestricted: reads from state.overworld.crossedEdges
   * - Grouped/Polar: computed from effective world mismatch between source and dest tiles
   */
  private isEdgeCrossed(exitName: string, sourceOwid?: number, destOwid?: number): boolean {
    const crossed = this.state.settings.owCrossed;
    if (crossed === "none") return false;

    if (crossed === "unrestricted") {
      return !!this.state.overworld.crossedEdges[exitName];
    }

    // Grouped and Polar: edge is crossed if source and dest tiles are in
    // different effective worlds (tile flip causes world-crossing at boundaries)
    if ((crossed === "grouped" || crossed === "polar") && sourceOwid != null && destOwid != null) {
      return this.getEffectiveWorld(sourceOwid) !== this.getEffectiveWorld(destOwid);
    }

    return false;
  }

  /**
   * Get the effective world state string for requirement evaluation on a region.
   * When a tile is flipped (OWR Mixed), exits from that tile should be evaluated
   * using the opposite world state (e.g., mirror becomes available on flipped-to-DW tiles).
   * Returns undefined when no override is needed.
   */
  private getEffectiveWorldState(regionName: string, destRegionName?: string): string | undefined {
    if (!this.isOwrActive || !this.state.settings.owMixed) return undefined;

    let owid = this.metadata.regionToOwid.get(regionName);

    // For regions without an owid (e.g. Menu), fall back to the destination's
    // overworld tile. This lets S&Q exits evaluate with the correct world state
    // when the destination tile is flipped (e.g. standverted).
    if (owid == null && destRegionName) {
      owid = this.metadata.interiorToOwid.get(destRegionName) ?? this.metadata.regionToOwid.get(destRegionName);
    }

    if (owid == null) return undefined;

    const effectiveWorld = this.getEffectiveWorld(owid);
    const vanillaWorld = this.getVanillaWorld(owid);

    if (effectiveWorld !== vanillaWorld) {
      // Tile is flipped — use opposite world state for requirements
      const ws = this.state.settings.worldState;
      if (ws === "open" || ws === "standard") return "inverted";
      if (ws === "inverted" || ws === "standverted") return "open";
      if (ws === "inverted_1") return "open";
    }
    return undefined;
  }

  private resolveRouteRegionName(regionOrEntranceName: string): string | undefined {
    if (this.regions[regionOrEntranceName]) return regionOrEntranceName;
    return this.metadata.entranceToParentRegion.get(regionOrEntranceName);
  }

  private isResetRegion(regionName: string): boolean {
    return regionName === "Menu" || regionName === "Flute Sky" || this.regions[regionName]?.type === "Menu";
  }

  private evaluateRouteExitRequirements(exit: ExitLogic[string], fromRegion: string, ctx: RouteSearchContext, linkState: LinkState = "link"): LogicStatus {
    const evalCtx: EvaluationContext = {
      regionName: fromRegion,
      linkState,
      canReachRegion: (name: string) => ctx.reachable.get(name)?.status ?? "unavailable",
      canReachFromRegion: (source: string, target: string) => this.canReachFromRegion(source, target, ctx.reachable),
      effectiveWorldState: this.getEffectiveWorldState(fromRegion, exit.to),
    };

    return this.requirementEvaluator.evaluateWorldLogic(exit.requirements, evalCtx);
  }

  private setRouteReachability(ctx: RouteSearchContext, regionName: string, status: LogicStatus, linkState: LinkState): boolean {
    const existing = ctx.reachable.get(regionName);
    if (!existing) {
      ctx.reachable.set(regionName, { status, linkState });
      ctx.queue.push(regionName);
      return true;
    }

    const combinedStatus = combineStatuses(existing.status, status);
    const combinedLinkState = combineLinkStates(existing.linkState, linkState);
    if (combinedStatus !== existing.status || combinedLinkState !== existing.linkState) {
      ctx.reachable.set(regionName, { status: combinedStatus, linkState: combinedLinkState });
      ctx.queue.push(regionName);
      return true;
    }

    return false;
  }

  private processRouteExit(exitName: string, exit: ExitLogic[string], fromRegion: string, fromReachability: RegionReachability, ctx: RouteSearchContext): boolean {
    if (!exit?.to || this.isResetRegion(exit.to)) return false;

    const exitStatus = this.evaluateRouteExitRequirements(exit, fromRegion, ctx, fromReachability.linkState);
    if (exitStatus === "unavailable") {
      ctx.blockedExits.push({ exitName, exit, from: fromRegion });
      return false;
    }

    const newLinkState = this.computeLinkStateForExit(fromReachability.linkState, exit.type, exitName, exit.to);
    const newStatus = minimumStatus(fromReachability.status, exitStatus);
    return this.setRouteReachability(ctx, exit.to, newStatus, newLinkState);
  }

  private reevaluateRouteBlockedExits(ctx: RouteSearchContext): boolean {
    let madeProgress = false;
    const stillBlocked: RouteSearchContext["blockedExits"] = [];

    for (const { exitName, exit, from } of ctx.blockedExits) {
      if (!exit?.to || this.isResetRegion(exit.to)) continue;
      const fromReachability = ctx.reachable.get(from);
      if (!fromReachability) {
        stillBlocked.push({ exitName, exit, from });
        continue;
      }

      const exitStatus = this.evaluateRouteExitRequirements(exit, from, ctx, fromReachability.linkState);
      if (exitStatus === "unavailable") {
        stillBlocked.push({ exitName, exit, from });
        continue;
      }

      const newLinkState = this.computeLinkStateForExit(fromReachability.linkState, exit.type, exitName, exit.to);
      const newStatus = minimumStatus(fromReachability.status, exitStatus);
      if (this.setRouteReachability(ctx, exit.to, newStatus, newLinkState)) {
        madeProgress = true;
      }
    }

    ctx.blockedExits = stillBlocked;
    return madeProgress;
  }

  private searchRouteFromRegion(sourceRegion: string, targetRegion: string, sourceLinkState: LinkState): LogicStatus {
    const ctx: RouteSearchContext = {
      reachable: new Map([[sourceRegion, { status: "available", linkState: sourceLinkState }]]),
      queue: [sourceRegion],
      blockedExits: [],
    };

    let madeProgress = true;
    while (madeProgress) {
      madeProgress = false;

      while (ctx.queue.length > 0) {
        const current = ctx.queue.shift()!;
        const regionReachability = ctx.reachable.get(current)!;
        const regionLogic = this.regions[current];
        if (!regionLogic?.exits) continue;

        for (const [exitName, exit] of exitEntries(regionLogic)) {
          if (this.processRouteExit(exitName, exit, current, regionReachability, ctx)) {
            madeProgress = true;
          }
        }
        // Statuses only improve, so once the target is fully available the answer is final
        if (ctx.reachable.get(targetRegion)?.status === "available") return "available";
      }

      if (this.reevaluateRouteBlockedExits(ctx)) {
        madeProgress = true;
      }
    }

    return ctx.reachable.get(targetRegion)?.status ?? "unavailable";
  }

  private canReachFromRegion(sourceRegionName: string, targetRegionName: string, knownReachable?: Map<string, RegionReachability>): LogicStatus {
    const sourceRegion = this.resolveRouteRegionName(sourceRegionName);
    const targetRegion = this.resolveRouteRegionName(targetRegionName);
    if (!sourceRegion || !targetRegion) return "unavailable";

    const knownSource = knownReachable?.get(sourceRegion);
    if (knownReachable && (!knownSource || knownSource.status === "unavailable")) {
      return "unavailable";
    }

    if (sourceRegion === targetRegion) {
      return knownSource?.status ?? "available";
    }

    const searchKey = `${sourceRegion}\u0000${targetRegion}`;
    const sourceLinkState = knownSource?.linkState ?? "link";
    if (this.routeCacheEnabled) {
      if (this.routeCacheForMap !== knownReachable) {
        this.routeResultCache.clear();
        this.routeCacheForMap = knownReachable;
      }
      const cached = this.routeResultCache.get(searchKey);
      if (cached !== undefined) return cached;
    }
    if (this.canReachFromInProgress.has(searchKey)) {
      return "unavailable";
    }

    const sourceStatus = knownSource?.status ?? "available";
    const routeKey = `${searchKey}\u0000${sourceLinkState}`;
    let routeStatus = this.routeSearchCache.get(routeKey);
    if (routeStatus === undefined) {
      // Only outermost searches are cached: a nested search can be cut short by the cycle guard above.
      const outermost = this.canReachFromInProgress.size === 0;
      this.canReachFromInProgress.add(searchKey);
      try {
        routeStatus = this.searchRouteFromRegion(sourceRegion, targetRegion, sourceLinkState);
      } finally {
        this.canReachFromInProgress.delete(searchKey);
      }
      if (outermost) this.routeSearchCache.set(routeKey, routeStatus);
    }
    const result = minimumStatus(sourceStatus, routeStatus);
    if (this.routeCacheEnabled) {
      this.routeResultCache.set(searchKey, result);
    }
    return result;
  }

  public calculateAll() {
    const reachableRegions = this.traverse();
    const { locationStatuses: locationsLogic, locationReasons } = this.evaluateLocations(reachableRegions);
    const { entranceStatuses: entrancesLogic, entranceReasons } = this.evaluateEntrances(reachableRegions);
    if (this.staticKeyLogic && this.metadata.staticBaseRegions) {
      const technical = this.calculateTechnicalKeyAccess(this.metadata.staticBaseRegions);
      mergeTechnicalKeyAccess(locationsLogic, locationReasons, technical.locationsLogic, technical.locationReasons);
      mergeTechnicalKeyAccess(entrancesLogic, entranceReasons, technical.entrancesLogic, technical.entranceReasons);
    }
    return { locationsLogic, locationReasons, entrancesLogic, entranceReasons };
  }

  /**
   * Static key logic: what is technically reachable with what the player actually has, by spending
   * keys on doors (the regular key engine on the graph without the static overlay). Small keys and the
   * big key are treated as wild so only collected keys and a marked big key count; nothing is inferred.
   */
  private calculateTechnicalKeyAccess(baseRegions: Record<string, RegionLogic>) {
    const settings = { ...this.state.settings, wildSmallKeys: "wild" as const, wildBigKeys: true, keyLogic: "partial" as const };
    const state: GameState = { ...this.state, settings };
    const metadata: RegionMetadata = { ...this.metadata, staticTRVariant: undefined, staticBaseRegions: undefined };
    return new OverworldTraverser(state, { ...this.logicSet, regions: baseRegions }, metadata, "partial").calculateAll();
  }

  // Memo: region → dungeon id (called per location per evaluation pass).
  private dungeonIdByRegion = new Map<string, string | undefined>();

  private getDungeonIdFromRegion(regionName: string): string | undefined {
    if (this.dungeonIdByRegion.has(regionName)) return this.dungeonIdByRegion.get(regionName);
    let result: string | undefined;
    for (const prefix of DOOR_PREFIXES) {
      if (regionName.startsWith(prefix)) {
        result = doorPrefixToDungeon[prefix];
        break;
      }
    }
    // Hyrule Castle's rooms don't share a door prefix ("Hyrule Castle Lobby", "Hyrule Dungeon Cellblock",
    // "Sanctuary"); match them on dungeon regions only, so "Hyrule Castle Area" etc. stay overworld
    if (!result && this.regions[regionName]?.type === "Dungeon" && (HC_REGION_PREFIXES.some((p) => regionName.startsWith(p)) || regionName === "Sanctuary")) {
      result = "hc";
    }
    this.dungeonIdByRegion.set(regionName, result);
    return result;
  }

  private getDungeonIdFromPortal(portalName: string): string | undefined {
    for (const [prefix, dungeonId] of PORTAL_PREFIX_ENTRIES) {
      if (portalName.startsWith(prefix)) {
        return dungeonId;
      }
    }
    return undefined;
  }

  private initStartRegions(): OverworldTraverserContext {
    const startRegions = ["Menu", "Flute Sky"];
    const reachable = new Map<string, RegionReachability>();

    for (const regionName of startRegions) {
      reachable.set(regionName, {
        status: "available",
        linkState: "link", // This might need tweaking if entrance shuffle and start in non-home world
      });
    }

    return {
      reachable,
      queue: [...startRegions],
      blockedExits: new Map(),
      pendingDungeons: new Map<string, Map<string, { linkState: LinkState; status: LogicStatus; keyCost: number; oolReasons?: string[] }>>(),
      allDiscoveredPortals: new Map<string, Map<string, { linkState: LinkState; status: LogicStatus; keyCost: number; oolReasons?: string[] }>>(),
      overworldKeyCost: new Map<string, number>(),
      dungeonRegionResults: new Map(),
    };
  }

  /**
   * Compute the destination region's LinkState for a given exit transition.
   *
   * - Moon Pearl: always returns "link" regardless of destination.
   * - Overworld destinations (LightWorld/DarkWorld, or OWR-resolved): the
   *   destination's effective world determines link vs bunny. Superbunny
   *   never persists through an overworld return.
   * - Non-overworld destinations (entrance into a cave/dungeon/etc.): the
   *   player's current state is preserved by default. If they are currently
   *   a bunny but have the Mirror, they can mirror-cancel on the frame of
   *   entry to become a superbunny inside the entrance \u2014 gated by
   *   logicMode (in logic for owglitches/hybridglitches, a sequence break
   *   in noglitches) and by the per-exit `SUPERBUNNY_BLOCKED_EXITS` list.
   */
  private computeLinkStateForExit(
    currentLinkState: LinkState,
    exitType: string,
    exitName?: string,
    destRegionName?: string,
  ): LinkState {
    if (this.state.items.moonpearl.amount > 0) return "link"; // Never a bunny if we have moon pearl

    const isInverted = this.isInverted;
    const bunnyIf = (becomesBunny: boolean): LinkState => (becomesBunny ? "bunny" : "link");

    // OWR: determine bunny state from effective world of destination tile
    if (this.isOwrActive && destRegionName) {
      const destOwid = this.metadata.regionToOwid.get(destRegionName);
      if (destOwid != null) {
        let effectiveWorld = this.getEffectiveWorld(destOwid);

        // Crossed: edge crossing flips the effective world
        if (this.state.settings.owCrossed !== "none" && exitName && this.metadata.tileBoundaryExits.has(exitName)) {
          // Find source owid from the exit's source region
          const sourceRegion = this.metadata.exitToSourceRegion.get(exitName);
          const sourceOwid = sourceRegion ? this.metadata.regionToOwid.get(sourceRegion) : undefined;
          if (this.isEdgeCrossed(exitName, sourceOwid, destOwid)) {
            effectiveWorld = effectiveWorld === "light" ? "dark" : "light";
          }
        }

        if (effectiveWorld === "dark") return bunnyIf(!isInverted);
        if (effectiveWorld === "light") return bunnyIf(isInverted);
      }
    }

    // Vanilla logic: bunny state determined by exit type
    if (exitType === "LightWorld") return bunnyIf(isInverted);
    if (exitType === "DarkWorld") return bunnyIf(!isInverted);

    // Superbunny Cave: a bunny dropping down the cave's hole comes back up the climb as a superbunny and can
    // open the chests (OWR bunny rules, owglitches / hybridglitches; a sequence break in noglitches)
    if (currentLinkState === "bunny" && exitName === SUPERBUNNY_CAVE_CLIMB && this.canSuperBunnyCave()) {
      return "superbunny";
    }

    // Non-overworld destination (cave/dungeon entrance). If currently a bunny
    // with the Mirror, the player can mirror-cancel on the frame of entry to
    // become a superbunny inside the entrance.
    if (
      currentLinkState === "bunny"
      && this.canSuperBunny()
      && this.state.items.mirror?.amount > 0
      && (!exitName || !SUPERBUNNY_BLOCKED_EXITS.has(exitName))
    ) {
      return "superbunny";
    }

    return currentLinkState;
  }

  /**
   * Whether superbunny entry is currently allowed. In logic for
   * overworldglitches/hybridglitches (and nologic), a sequence break in
   * noglitches gated by `settings.sequenceBreaks.canSuperBunny`.
   */
  private canSuperBunny(): boolean {
    const mode = this.state.settings.logicMode;
    if (mode !== "noglitches") return true;
    return !!this.state.settings.sequenceBreaks?.canSuperBunny;
  }

  /** Superbunny through the Superbunny Cave drop: in logic for the glitched modes (OWR), a sequence break in noglitches. */
  private canSuperBunnyCave(): boolean {
    if (this.state.settings.logicMode !== "noglitches") return true;
    return !!this.state.settings.sequenceBreaks?.canSuperBunnyCave;
  }

  /** Upgrade a region's reachability if the new values are better. Returns true if anything changed. */
  private updateIfBetter(regionName: string, newStatus: LogicStatus, newLinkState: LinkState, ctx: OverworldTraverserContext, newOolReasons?: string[]): boolean {
    const current = ctx.reachable.get(regionName);
    if (!current) return false; // Can't update non-existent region, shouldn't happen though

    const combinedLinkState = combineLinkStates(current.linkState, newLinkState);
    const combinedStatus = combineStatuses(current.status, newStatus);
    // Nothing improved — leave the region untouched.
    if (combinedLinkState === current.linkState && combinedStatus === current.status) return false;

    ctx.reachable.set(regionName, {
      status: combinedStatus,
      linkState: combinedLinkState,
      crystalStates: current.crystalStates,
      oolReasons: keepsReasons(combinedStatus) ? mergeOolReasons(current.oolReasons, newOolReasons) : undefined,
    });

    // The region's reachability improved (better status and/or link state). Re-queue
    // it so its exits are re-evaluated and the improvement propagates downstream.
    // Without this, a region first reached via an "ool" (or bunny) path and later
    // upgraded to "available" would leave already-processed downstream regions stuck
    // at the worse status. Statuses and link states only ever improve monotonically,
    // so re-queueing is bounded and terminates.
    ctx.queue.push(regionName);
    return true;
  }

  /**
   * Evaluate exit requirements. When `forDiscovery` is true, uses the all-items
   * evaluator (partial mode) to discover portals reachable with full inventory.
   * Pass `reasons` to collect sequence-break keys when the result is "ool".
   * `linkState` is the player's state at `fromRegion`; it gates link-only actions
   * (e.g. bombs) that a bunny cannot perform.
   */
  private evaluateExitRequirements(exit: ExitLogic[string], fromRegion: string, ctx: OverworldTraverserContext, forDiscovery = false, reasons?: Set<string>, linkState: LinkState = "link"): LogicStatus {
    const evalCtx: EvaluationContext = {
      regionName: fromRegion,
      linkState,
      canReachRegion: (name: string) => ctx.reachable.get(name)?.status ?? "unavailable",
      canReachFromRegion: (source: string, target: string) => this.canReachFromRegion(source, target, ctx.reachable),
      effectiveWorldState: this.getEffectiveWorldState(fromRegion, exit.to),
      reasons: forDiscovery ? undefined : reasons,
    };

    const evaluator = forDiscovery ? (this.allItemsEvaluator ?? this.requirementEvaluator) : this.requirementEvaluator;
    return evaluator.evaluateWorldLogic(exit.requirements, evalCtx);
  }

  private processExit(exitName: string, exit: ExitLogic[string], fromRegion: string, fromRegionReachability: RegionReachability, ctx: OverworldTraverserContext): boolean {
    if (!exit?.to) return false;

    // OWR: Block flute exits to tiles whose effective world prevents flute usage.
    // In Open mode, can only flute to effectively-LW tiles.
    // In Inverted mode, can only flute to effectively-DW tiles.
    if (this.isOwrActive && this.metadata.fluteSpotExits.has(exitName)) {
      const destOwid = this.metadata.regionToOwid.get(exit.to);
      if (destOwid != null) {
        const effectiveWorld = this.getEffectiveWorld(destOwid);
        if ((!this.isInverted && effectiveWorld === "dark") || (this.isInverted && effectiveWorld === "light")) {
          return false; // Can't flute to this tile — wrong effective world
        }
      }
    }

    const recheckKey = `${fromRegion}|${exitName}`;
    const currentReachability = ctx.reachable.get(exit.to);

    // For dungeon exits in partial mode, use all-items evaluator to discover portals
    // that would be reachable with full inventory.
    // Collect reasons for non-dungeon exits so oolReasons can be propagated.
    const forDiscovery = exit.type === "Dungeon" && !!this.allItemsEvaluator;
    const exitReasons = (exit.type !== "Dungeon") ? new Set<string>() : undefined;
    // Discovery assumes full inventory (incl. moon pearl) so the player is Link;
    // otherwise use the actual link state at the source region.
    const exitLinkState = forDiscovery ? "link" : fromRegionReachability.linkState;
    const exitStatus = this.evaluateExitRequirements(exit, fromRegion, ctx, forDiscovery, exitReasons, exitLinkState);

    if (exitStatus === "unavailable") {
      ctx.blockedExits.set(recheckKey, { exitName, exit, from: fromRegion });
      return false;
    }

    if (exit.type === "Dungeon") {
      let madeProgress = false;
      const dungeonId = this.getDungeonIdFromPortal(exit.to);
      if (dungeonId) {
        const newLinkState = this.computeLinkStateForExit(fromRegionReachability.linkState, exit.type, exitName, exit.to);
        // For dungeon portals in partial mode, compute actual status with real
        // inventory (the exitStatus came from the all-items evaluator for discovery).
        const portalExitReasons = new Set<string>();
        const actualExitStatus = this.allItemsEvaluator ? this.evaluateExitRequirements(exit, fromRegion, ctx, false, portalExitReasons, fromRegionReachability.linkState) : exitStatus;
        const newStatus = minimumStatus(fromRegionReachability.status, actualExitStatus === "unavailable" ? "unavailable" : actualExitStatus);
        const portalOolReasons = keepsReasons(newStatus)
          ? mergeOolReasons(fromRegionReachability.oolReasons, portalExitReasons.size ? Array.from(portalExitReasons) : undefined)
          : undefined;

        // Get the key cost to reach this overworld region (if it was reached via a dungeon exit)
        const regionKeyCost = ctx.overworldKeyCost.get(fromRegion) ?? 0;

        // Add to pending dungeons for this iteration
        if (!ctx.pendingDungeons.has(dungeonId)) {
          ctx.pendingDungeons.set(dungeonId, new Map());
        }

        // Also track in allDiscoveredPortals for persistence across iterations
        if (!ctx.allDiscoveredPortals.has(dungeonId)) {
          ctx.allDiscoveredPortals.set(dungeonId, new Map());
        }

        // Add or update portal status (main traversal may find a better status)
        const existingPortal = ctx.allDiscoveredPortals.get(dungeonId)!.get(exit.to);
        if (!existingPortal) {
          ctx.pendingDungeons.get(dungeonId)!.set(exit.to, { linkState: newLinkState, status: newStatus, keyCost: regionKeyCost, oolReasons: portalOolReasons });
          ctx.allDiscoveredPortals.get(dungeonId)!.set(exit.to, { linkState: newLinkState, status: newStatus, keyCost: regionKeyCost, oolReasons: portalOolReasons });
          madeProgress = true;
        } else if (isBetterStatus(newStatus, existingPortal.status)) {
          // Update to better status. If the previous status was the partial-mode
          // discovery placeholder ("unavailable"), its link state is a fiction —
          // it defaults to "link" when the source region isn't actually reachable
          // (which happens for portals only reachable through a dungeon connector,
          // since the actual-inventory BFS skips Dungeon exits). Replace it with
          // the real reaching link state instead of combining, so a portal only
          // reachable as a bunny isn't wrongly upgraded to "link".
          const wasPlaceholder = existingPortal.status === "unavailable";
          existingPortal.status = newStatus;
          existingPortal.linkState = wasPlaceholder ? newLinkState : combineLinkStates(newLinkState, existingPortal.linkState);
          existingPortal.keyCost = Math.min(existingPortal.keyCost, regionKeyCost);
          existingPortal.oolReasons = portalOolReasons;
          ctx.pendingDungeons.get(dungeonId)!.set(exit.to, existingPortal);
          madeProgress = true;
        }

        // Keep the exit registered for re-evaluation until the portal reaches
        // "available" — its requirements (or the source region's status) may
        // still improve when other regions become reachable.
        const portalNow = ctx.allDiscoveredPortals.get(dungeonId)!.get(exit.to)!;
        if (portalNow.status === "available") {
          ctx.blockedExits.delete(recheckKey);
        } else {
          ctx.blockedExits.set(recheckKey, { exitName, exit, from: fromRegion });
        }
      }
      return madeProgress; // We process dungeon entrances separately
    }

    const newLinkState = this.computeLinkStateForExit(fromRegionReachability.linkState, exit.type, exitName, exit.to);
    const newStatus = minimumStatus(fromRegionReachability.status, exitStatus);
    const newOolReasons = keepsReasons(newStatus)
      ? mergeOolReasons(fromRegionReachability.oolReasons, exitReasons?.size ? Array.from(exitReasons) : undefined)
      : undefined;

    let madeProgress: boolean;
    if (!currentReachability) {
      ctx.reachable.set(exit.to, {
        status: newStatus,
        linkState: newLinkState,
        oolReasons: newOolReasons,
      });
      ctx.queue.push(exit.to);
      madeProgress = true;
    } else {
      madeProgress = this.updateIfBetter(exit.to, newStatus, newLinkState, ctx, newOolReasons);
    }

    // An exit that didn't evaluate fully "available" (ool / possible) may still
    // improve when a canReach target becomes reachable — keep it registered so
    // re-evaluation can upgrade the destination later. Never downgrade.
    if (exitStatus === "available") {
      ctx.blockedExits.delete(recheckKey);
    } else {
      ctx.blockedExits.set(recheckKey, { exitName, exit, from: fromRegion });
    }

    return madeProgress;
  }

  /**
   * A dungeon room's reachability over every dungeon traversal that reaches it: the best status, with
   * the link state of the traversal(s) giving that status (a link state from a worse path would let a
   * bunny act as Link). Ties combine link states, crystal states and reasons.
   */
  private bestDungeonRegionState(ctx: OverworldTraverserContext, regionName: string): RegionReachability | undefined {
    let best: RegionReachability | undefined;
    for (const results of ctx.dungeonRegionResults.values()) {
      const state = results.get(regionName);
      if (!state) continue;
      if (!best || isBetterStatus(state.status, best.status)) {
        best = { status: state.status, linkState: state.linkState, crystalStates: new Set(state.crystalStates), oolReasons: state.oolReasons };
      } else if (state.status === best.status) {
        best.linkState = combineLinkStates(best.linkState, state.linkState);
        for (const crystalState of state.crystalStates) best.crystalStates!.add(crystalState);
        best.oolReasons = mergeOolReasons(best.oolReasons, state.oolReasons);
      }
    }
    return best;
  }

  private processPendingDungeons(ctx: OverworldTraverserContext): boolean {
    let madeProgress = false;

    for (const dungeonId of ctx.pendingDungeons.keys()) {
      // Use ALL discovered portals (not just new ones) for correct multi-entry status.
      const allPortals = ctx.allDiscoveredPortals.get(dungeonId);
      if (!allPortals || allPortals.size === 0) continue;

      const entryMap = new Map<string, { linkState: LinkState }>();
      const entryStatus = new Map<string, LogicStatus>();
      const entryKeyCost = new Map<string, number>();
      const entryOolReasons = new Map<string, string[]>();

      // Use ALL discovered portals for this dungeon
      for (const [portalName, portalData] of allPortals) {
        entryMap.set(portalName, {
          linkState: portalData.linkState,
        });
        entryStatus.set(portalName, portalData.status);
        entryKeyCost.set(portalName, portalData.keyCost);
        if (portalData.oolReasons?.length) {
          entryOolReasons.set(portalName, portalData.oolReasons);
        }
      }

      // Get dungeon keys and big key status
      const inventoryKeys = this.state.dungeons[dungeonId]?.smallKeys ?? 0;

      // Traverse the dungeon with a canReach callback for overworld regions.
      let dungeonTraverser = this.dungeonTraverserCache.get(dungeonId);
      if (!dungeonTraverser) {
        dungeonTraverser = new DungeonTraverser(this.state, this.logicSet, dungeonId, this.protection, this.staticKeyRuntime, (source, target) =>
          this.canReachFromRegion(source, target),
        );
        this.dungeonTraverserCache.set(dungeonId, dungeonTraverser);
      }
      const canReachOverworldRegion = (regionName: string): LogicStatus => {
        const regionReach = ctx.reachable.get(regionName);
        if (!regionReach) return "unavailable";

        // If the player is a bunny (or superbunny) at this region, they can't interact
        // Return unavailable for non-link regions since canReach implies interaction
        if (regionReach.linkState !== "link") {
          return "unavailable";
        }

        return regionReach.status;
      };

      let result = dungeonTraverser.traverse(entryMap, entryStatus, inventoryKeys, entryKeyCost, canReachOverworldRegion, entryOolReasons);

      // Static key logic with in-dungeon keys: keys still missing may be in reachable unchecked
      // locations. Assume as many as there are such locations (capped by the keys left) and
      // re-traverse; what only opens up this way is "possible". Extra keys only ever grow, so this
      // is bounded by the dungeon's chest key count.
      if (this.staticKeyLogic && this.state.settings.wildSmallKeys === "inDungeon") {
        for (;;) {
          const findable = this.countFindableStaticKeys(dungeonId, result.regionStatuses, ctx.reachable);
          if (findable <= (this.staticKeyRuntime.extraKeys[dungeonId] ?? 0)) break;
          this.staticKeyRuntime.extraKeys[dungeonId] = findable;
          this.routeSearchCache.clear(); // routes through this dungeon may open up
          result = dungeonTraverser.traverse(entryMap, entryStatus, inventoryKeys, entryKeyCost, canReachOverworldRegion, entryOolReasons);
        }
      }

      // Store key-gated regions from first traversal only (most conservative set).
      if (!this.dungeonKeyGating.has(dungeonId)) this.dungeonKeyGating.set(dungeonId, result.keyGating);
      // The first traversal runs once the overworld BFS is done, so its usable entries are the ones
      // reachable from the overworld (not portals only reachable back out through the dungeon itself).
      // Later traversals may seed entries the first one lacked (e.g. Turtle Rock's front portal, seeded
      // after the ledge entries). Rooms they reach without keys may hold the key, so add them (only the
      // gated ones count: see fillKeyGating).
      const alt = this.dungeonSmallKeyAltAccessRegions.get(dungeonId);
      if (!alt) this.dungeonSmallKeyAltAccessRegions.set(dungeonId, new Set(result.smallKeyAltAccessRegions));
      else for (const regionName of result.smallKeyAltAccessRegions) alt.add(regionName);

      // Incorporate dungeon region statuses. This dungeon's latest traversal replaces its previous
      // results; each room it touches then takes the best result over all dungeons reaching it.
      const previousResults = ctx.dungeonRegionResults.get(dungeonId);
      ctx.dungeonRegionResults.set(dungeonId, result.regionStatuses);
      const touched = new Set(result.regionStatuses.keys());
      if (previousResults) for (const regionName of previousResults.keys()) touched.add(regionName);
      for (const regionName of touched) {
        const best = this.bestDungeonRegionState(ctx, regionName);
        if (!best) continue;
        const existing = ctx.reachable.get(regionName);
        if (!existing || existing.status !== best.status || existing.linkState !== best.linkState) {
          ctx.reachable.set(regionName, best);
          madeProgress = true;
        }
      }

      // Process external exits (dungeon -> overworld)
      // In the pre-mutated graph, dungeon return exits already point to the correct
      // overworld region (entrance shuffle reverse remaps are baked into the graph).
      for (const [exitName, exitInfo] of result.externalExits) {
        if (exitInfo.status === "unavailable") continue;

        const resolvedTo = exitInfo.to;
        const resolvedType = this.regions[exitInfo.to]?.type ?? "LightWorld";

        // Track the key cost for this overworld region
        // Use the minimum key cost if we've seen it before
        const existingKeyCost = ctx.overworldKeyCost.get(resolvedTo);
        if (existingKeyCost === undefined || exitInfo.keysUsedToReach < existingKeyCost) {
          ctx.overworldKeyCost.set(resolvedTo, exitInfo.keysUsedToReach);
        }

        const newLink = this.computeLinkStateForExit(exitInfo.linkState, resolvedType, exitName, resolvedTo);
        if (!ctx.reachable.has(resolvedTo)) {
          ctx.reachable.set(resolvedTo, {
            status: exitInfo.status,
            linkState: newLink,
          });
          ctx.queue.push(resolvedTo);
          madeProgress = true;
        } else if (this.updateIfBetter(resolvedTo, exitInfo.status, newLink, ctx)) {
          // The region was already reached (possibly via a worse path, e.g. an
          // out-of-logic overworld route processed before dungeons ran). The
          // dungeon exit provides a better status/link state — upgrade it and
          // let updateIfBetter's re-queue propagate the improvement downstream.
          madeProgress = true;
        }
      }
    }

    // Clear processed dungeons
    ctx.pendingDungeons.clear();

    return madeProgress;
  }

  /**
   * Static key logic: how many of a dungeon's missing small keys could be in locations that are
   * reachable now and not yet checked. Only counts locations, never what is in them.
   */
  private countFindableStaticKeys(dungeonId: string, dungeonRegions: Map<string, RegionReachability>, overworld: Map<string, RegionReachability>): number {
    const chestKeys = DungeonsData[dungeonId]?.totalLocations?.smallkeys ?? 0;
    const collected = Math.min(this.state.dungeons[dungeonId]?.smallKeys ?? 0, chestKeys);
    const missing = chestKeys - collected;
    if (missing <= 0) return 0;

    if (!this.locationRegion) {
      this.locationRegion = new Map();
      for (const [regionName, region] of Object.entries(this.regions)) {
        for (const locationName of Object.keys(region.locations ?? {})) this.locationRegion.set(locationName, regionName);
      }
    }

    let findable = 0;
    for (const locationName of staticKeyCandidates(dungeonId, this.state.settings)) {
      if (this.state.checks?.[locationName]?.checked) continue;
      const regionName = this.locationRegion.get(locationName);
      if (!regionName) continue;
      const region = dungeonRegions.get(regionName) ?? overworld.get(regionName);
      if (!region || region.status === "unavailable" || region.linkState === "bunny") continue;
      const status = this.requirementEvaluator.evaluateWorldLogic(this.regions[regionName].locations[locationName].requirements, {
        regionName,
        dungeonId,
        crystalStates: region.crystalStates,
        linkState: region.linkState,
        canReachRegion: (name: string) => dungeonRegions.get(name)?.status ?? overworld.get(name)?.status ?? "unavailable",
        effectiveWorldState: this.getEffectiveWorldState(regionName),
      });
      if (status !== "unavailable" && ++findable >= missing) break;
    }
    return findable;
  }

  public evaluateLocations(reachable: Map<string, RegionReachability>): { locationStatuses: Record<string, LogicStatus>; locationReasons: Record<string, string[]> } {
    const locationStatuses: Record<string, LogicStatus> = {};
    const locationReasons: Record<string, string[]> = {};

    if (this.state.settings.logicMode === "nologic") {
      // Return all locations as available
      for (const regionLogic of Object.values(this.regions)) {
        if (!regionLogic.locations) continue;
        for (const locationName of Object.keys(regionLogic.locations)) {
          locationStatuses[locationName] = "available";
        }
      }
      return { locationStatuses, locationReasons };
    }

    for (const [regionName, regionLogic] of Object.entries(this.regions)) {
      if (!regionLogic.locations) {
        continue;
      }
      const regionReachability = reachable.get(regionName);

      for (const [locationName, locationLogic] of Object.entries(regionLogic.locations)) {
        if (!regionReachability) {
          locationStatuses[locationName] = "unavailable";
          continue;
        }

        // Bunny: cannot interact with most locations.
        // Superbunny: can interact with locations unless they require swimming
        // (flippers) or damage-boosting (canTakeDamage) — those are blocked
        // inside resolveSimple/canTakeDamage when linkState === "superbunny".
        if (regionReachability?.linkState === "bunny" && !BUNNY_EXEMPT_LOCATIONS.has(locationName)) {
          locationStatuses[locationName] = "unavailable";
          continue;
        }

        // Big Chests require the big key to open (when wildBigKeys is enabled)
        // (unless another dungeon's big key also opens it: HMG Mire big key in Hera / Swamp; its rule decides)
        if (locationName.includes("Big Chest") && this.state.settings.wildBigKeys && !opensWithOtherBigKey(locationLogic.requirements)) {
          const dungeonId = this.getDungeonIdFromRegion(regionName);
          if (dungeonId && !this.state.dungeons[dungeonId]?.bigKey) {
            locationStatuses[locationName] = "unavailable";
            continue;
          }
        }

        const reasons = new Set<string>();
        const evalCtx: EvaluationContext = {
          regionName: regionName,
          dungeonId: this.getDungeonIdFromRegion(regionName),
          crystalStates: regionReachability.crystalStates,
          linkState: regionReachability.linkState,
          canReachRegion: (name: string) => reachable.get(name)?.status ?? "unavailable",
          canReachFromRegion: (source: string, target: string) => this.canReachFromRegion(source, target, reachable),
          effectiveWorldState: this.getEffectiveWorldState(regionName),
          reasons,
        };

        const locationStatus = this.requirementEvaluator.evaluateWorldLogic(locationLogic.requirements, evalCtx);
        let finalStatus = minimumStatus(regionReachability.status, locationStatus);
        // In noglitches, superbunny is a sequence break — cap all accessible locations at ool.
        if (regionReachability.linkState === "superbunny" && this.state.settings.logicMode === "noglitches") {
          finalStatus = minimumStatus(finalStatus, "ool");
          if (finalStatus === "ool") reasons.add(regionName === "Superbunny Cave (Top)" ? "canSuperBunnyCave" : "canMirrorSuperBunny");
        }
        // Merge region-level reasons (e.g. from dungeon traversal: die-to-revive, hover, static key assumptions)
        if (keepsReasons(finalStatus) && regionReachability.oolReasons) {
          for (const r of regionReachability.oolReasons) reasons.add(r);
        }
        locationStatuses[locationName] = finalStatus;
        if (keepsReasons(finalStatus) && reasons.size > 0) {
          locationReasons[locationName] = Array.from(reasons);
        }
      }
    }

    // Post-process: Apply key inference for non-wild big/small keys.
    // When a key type is NOT in the world pool, infer whether key-locked
    // locations are accessible based on whether the player can reach all
    // potential key locations in the dungeon.
    type KeyInferencePass = {
      enabled: boolean;
      keyType: "bigKey" | "smallKey";
      gatedRegions: Map<string, Set<string>>;
      oolAccessRegions: Map<string, Map<string, string[]>>;
      isLocked: (locationName: string, regionName: string, gated: Set<string> | undefined) => boolean;
    };
    const passes: KeyInferencePass[] = [
      {
        enabled: !this.state.settings.wildBigKeys,
        keyType: "bigKey",
        gatedRegions: this.dungeonBigKeyGatedRegions,
        oolAccessRegions: this.dungeonBigKeyOolAccessRegions,
        isLocked: (locationName, regionName, gated) =>
          (gated?.has(regionName) ?? false) || locationName.includes("Big Chest"),
      },
      {
        // Static key logic infers findable keys itself (countFindableStaticKeys)
        enabled: this.state.settings.wildSmallKeys === "inDungeon" && !this.staticKeyLogic,
        keyType: "smallKey",
        gatedRegions: this.dungeonSmallKeyGatedRegions,
        oolAccessRegions: this.dungeonSmallKeyOolAccessRegions,
        isLocked: (_locationName, regionName, gated) => gated?.has(regionName) ?? false,
      },
    ];

    this.fillKeyGating(passes[0].enabled || passes[1].enabled, passes[1].enabled);
    for (const pass of passes) {
      if (!pass.enabled) continue;
      const availabilityReasons = new Map<string, string>();
      const availabilityMap = this.computeDungeonKeyAvailability(locationStatuses, pass.keyType, availabilityReasons);
      this.applyHMGUnplacedKeys(pass.keyType, availabilityMap, availabilityReasons, reachable);

      for (const [regionName, regionLogic] of Object.entries(this.regions)) {
        if (!regionLogic.locations || regionLogic.type !== "Dungeon") continue;
        const dungeonId = this.getDungeonIdFromRegion(regionName);
        if (!dungeonId) continue;
        const availability = availabilityMap.get(dungeonId);
        if (!availability || availability === "available") continue;

        const gated = pass.gatedRegions.get(dungeonId);
        // Reachable without the key through out-of-logic exits (e.g. breaking the ice in Ice Palace)
        const oolReasons = pass.oolAccessRegions.get(dungeonId)?.get(regionName);
        for (const locationName of Object.keys(regionLogic.locations)) {
          if (pass.isLocked(locationName, regionName, gated) && locationStatuses[locationName] !== undefined) {
            const current = locationStatuses[locationName];
            // Key uncertainty ("possible") must not hide that a location is out of logic (e.g. dark rooms)
            locationStatuses[locationName] = current === "ool" && availability === "possible" ? "ool" : minimumStatus(current, availability);
            if (oolReasons && (current === "available" || current === "ool") && isBetterStatus("ool", locationStatuses[locationName])) {
              locationStatuses[locationName] = "ool";
              locationReasons[locationName] = [...new Set([...(locationReasons[locationName] ?? []), ...oolReasons])];
              continue;
            }
            const reason = availabilityReasons.get(dungeonId);
            if (reason && locationStatuses[locationName] === "possible") {
              locationReasons[locationName] = [...new Set([...(locationReasons[locationName] ?? []), reason])];
            }
          }
        }
      }
    }

    return { locationStatuses, locationReasons };
  }

  public evaluateEntrances(reachable: Map<string, RegionReachability>): { entranceStatuses: Record<string, LogicStatus>; entranceReasons: Record<string, string[]> } {
    const entranceStatuses: Record<string, LogicStatus> = {};
    const entranceReasons: Record<string, string[]> = {};
    for (const entranceName of Object.keys(entranceLocations)) {
      // Find the overworld region containing this entrance
      const parentRegion = this.metadata.entranceToParentRegion.get(entranceName);
      if (!parentRegion) {
        entranceStatuses[entranceName] = "unavailable";
        continue;
      }
      const regionReachability = reachable.get(parentRegion);
      if (!regionReachability) {
        entranceStatuses[entranceName] = "unavailable";
        continue;
      }

      // Evaluate the exit requirements to enter this cave/dungeon.
      // Even though a bunny can walk to the entrance marker, some entrances
      // require interaction (e.g. bonk rocks need boots + moonpearl).
      const parentRegionLogic = this.regions[parentRegion];
      const exitDef = parentRegionLogic?.exits?.[entranceName];
      const reasons = new Set<string>();
      let finalStatus: LogicStatus;
      if (exitDef?.requirements) {
        const evalCtx: EvaluationContext = {
          regionName: parentRegion,
          linkState: regionReachability.linkState,
          canReachRegion: (name: string) => reachable.get(name)?.status ?? "unavailable",
          canReachFromRegion: (source: string, target: string) => this.canReachFromRegion(source, target, reachable),
          effectiveWorldState: this.getEffectiveWorldState(parentRegion, exitDef.to),
          reasons,
        };
        const exitStatus = this.requirementEvaluator.evaluateWorldLogic(exitDef.requirements, evalCtx);
        finalStatus = minimumStatus(regionReachability.status, exitStatus);
      } else {
        // No exit found or no requirements — entrance is freely accessible
        finalStatus = regionReachability.status;
      }
      entranceStatuses[entranceName] = finalStatus;

      // Surface the sequence-break reasons that make the entrance "ool": those
      // from the entrance's own exit requirements plus the ones inherited from
      // the parent region's reachability (e.g. reaching HC main via canReachHCMain).
      if (finalStatus === "ool") {
        if (regionReachability.oolReasons) {
          for (const r of regionReachability.oolReasons) reasons.add(r);
        }
        if (reasons.size > 0) {
          entranceReasons[entranceName] = Array.from(reasons);
        }
      }
    }
    return { entranceStatuses, entranceReasons };
  }

  /** The Mire clip into Hera / Swamp (OWR mire_clip), at its current link state. */
  private mireClipStatus(reachable: Map<string, RegionReachability>): LogicStatus {
    const torches = reachable.get("Mire Torches Top");
    if (!torches) return "unavailable";
    const mireClip: LogicRequirement = { allOf: ["canReach|Mire Torches Top", { anyOf: ["canDashClip", { allOf: ["canBombClip", "canLightFires"] }] }] };
    return this.requirementEvaluator.evaluateWorldLogic(
      { Open: { always: mireClip }, Inverted: { always: mireClip } },
      { regionName: "Mire Torches Top", linkState: torches.linkState, canReachRegion: (name) => reachable.get(name)?.status ?? "unavailable" },
    );
  }

  /**
   * Hybrid glitches places Tower of Hera's and Swamp Palace's small and big keys without logic (OWR Fill.py),
   * so they may be locked behind their own doors. Rooms behind those doors are then only possible, unless the
   * keys are in hand or another dungeon's keys open the doors after the Mire clip (Mire's big key in Hera;
   * Mire's or Hera's big key, or 6 Mire small keys, in Swamp).
   */
  private applyHMGUnplacedKeys(
    keyType: "bigKey" | "smallKey",
    availability: Map<string, LogicStatus>,
    reasons: Map<string, string>,
    reachable: Map<string, RegionReachability>,
  ): void {
    if (this.state.settings.logicMode !== "hybridglitches") return;
    const dungeons = this.state.dungeons;
    let mireClip: LogicStatus | undefined;
    const viaMireClip = (): boolean => (mireClip ??= this.mireClipStatus(reachable)) === "available";
    const hasFlippers = this.state.items.flippers.amount > 0;

    for (const dungeonId of HMG_UNPLACED_KEY_DUNGEONS) {
      if (!availability.has(dungeonId)) continue;
      let unlocked: boolean;
      if (keyType === "bigKey") {
        const mireBigKey = availability.get("mm") === "available";
        unlocked =
          !!dungeons[dungeonId]?.bigKey ||
          (dungeonId === "toh" && mireBigKey && viaMireClip()) ||
          (dungeonId === "sp" && (mireBigKey || !!dungeons["toh"]?.bigKey) && hasFlippers && viaMireClip());
      } else {
        unlocked =
          this.allShuffledSmallKeysCollected(dungeonId) ||
          (dungeonId === "sp" && (dungeons["mm"]?.smallKeys ?? 0) >= 6 && hasFlippers && viaMireClip());
      }
      if (unlocked) {
        availability.set(dungeonId, "available");
        continue;
      }
      availability.set(dungeonId, minimumStatus(availability.get(dungeonId)!, "possible"));
      reasons.set(dungeonId, `${keyType === "bigKey" ? "hmgBigKeyUnplaced" : "hmgSmallKeyUnplaced"}|${dungeonId}`);
    }
  }

  /**
   * Fills the gated region maps from each dungeon's first traversal, for the key types whose inference
   * runs (the small key inference also leaves big key gated regions to the big key inference).
   */
  private fillKeyGating(bigKey: boolean, smallKey: boolean): void {
    for (const [dungeonId, keyGating] of this.dungeonKeyGating) {
      if (bigKey && !this.dungeonBigKeyGatedRegions.has(dungeonId)) {
        const { gated, oolAccess } = keyGating("bigKey");
        this.dungeonBigKeyGatedRegions.set(dungeonId, gated);
        this.dungeonBigKeyOolAccessRegions.set(dungeonId, oolAccess);
      }
      if (smallKey && !this.dungeonSmallKeyGatedRegions.has(dungeonId)) {
        const { gated, oolAccess } = keyGating("smallKey");
        this.dungeonSmallKeyGatedRegions.set(dungeonId, gated);
        this.dungeonSmallKeyOolAccessRegions.set(dungeonId, oolAccess);
        const alt = this.dungeonSmallKeyAltAccessRegions.get(dungeonId);
        if (alt) for (const regionName of alt) if (!gated.has(regionName)) alt.delete(regionName);
      }
    }
  }

  /** Small keys of a dungeon in the item pool (same total as the key counter). */
  private shuffledSmallKeyCount(dungeonId: string): number {
    const dungeonData = DungeonsData[dungeonId]?.totalLocations;
    const chestKeys = dungeonData?.smallkeys ?? 0;
    const potteryKeys = isPotteryKeyShuffle(this.state.settings.pottery) ? (dungeonData?.keypots ?? 0) : 0;
    const dropKeys = this.state.settings.enemyDrop !== "none" ? (dungeonData?.keydrops ?? 0) : 0;
    return chestKeys + potteryKeys + dropKeys;
  }

  private allShuffledSmallKeysCollected(dungeonId: string): boolean {
    const dungeon = this.state.dungeons[dungeonId];
    return (dungeon?.smallKeys ?? 0) >= this.shuffledSmallKeyCount(dungeonId) + (dungeon?.manuallyChanged?.maxSmallKeys ?? 0);
  }

  /**
   * For each dungeon, determine if a key type (big or small) is accessible.
   * Returns a map of dungeonId -> LogicStatus indicating key availability.
   *
   * "Shuffle pool" locations where a key could end up:
   *   - Regular chest locations (always)
   *   - Big Chest (SK only — BK can't be in the big chest, but a shuffled SK can)
   *   - Key Drop locations (only when settings.keyDrop is enabled)
   *   - Pot Key locations (only when settings.pottery is "keys" or "cavekeys")
   *
   * Logic:
   * 1. (BK only) Player already has the key (autotracked) → "available"
   * 2. (SK only) No keys are shuffled (0 chest keys + pot/drop not enabled) → "available"
   * 3. All non-gated shuffle-pool locations reachable → "available"
   * 4. (BK only) All reachable non-gated locations checked → "unavailable"
   * 5. Not all reachable → "possible"
   */
  /**
   * Whether each dungeon's non-wild keys are guaranteed reachable. For "possible", `reasons` gets why:
   * keyUnreachable|<keyType>|<dungeonId>|<locations> (the key may be in locations not reachable yet) or
   * keyBehindOwnDoor|<dungeonId>|<locations> (a small key may be locked behind the door it opens).
   */
  private computeDungeonKeyAvailability(locationStatuses: Record<string, LogicStatus>, keyType: "bigKey" | "smallKey", reasons?: Map<string, string>): Map<string, LogicStatus> {
    const result = new Map<string, LogicStatus>();

    const isBigKey = keyType === "bigKey";
    const primaryGatedRegions = isBigKey ? this.dungeonBigKeyGatedRegions : this.dungeonSmallKeyGatedRegions;

    // Collect dungeon IDs from regions
    const dungeonIds = new Set<string>();
    for (const [regionName, regionLogic] of Object.entries(this.regions)) {
      if (regionLogic.type === "Dungeon") {
        const id = this.getDungeonIdFromRegion(regionName);
        if (id) dungeonIds.add(id);
      }
    }

    for (const dungeonId of dungeonIds) {
      // For BK: player already has BK → available
      if (isBigKey && this.state.dungeons[dungeonId]?.bigKey) {
        result.set(dungeonId, "available");
        continue;
      }

      // For BK: a big key that drops from an enemy (Hyrule Castle) stays on that enemy while enemy
      // drops aren't shuffled, so it is exactly as reachable as the drop itself
      const totals = DungeonsData[dungeonId]?.totalLocations;
      if (isBigKey && totals?.bigkeydrops && !totals?.bigkey && this.state.settings.enemyDrop === "none") {
        let dropStatus: LogicStatus | undefined;
        for (const [regionName, regionLogic] of Object.entries(this.regions)) {
          if (regionLogic.type !== "Dungeon" || this.getDungeonIdFromRegion(regionName) !== dungeonId) continue;
          const drop = Object.keys(regionLogic.locations ?? {}).find((name) => name.endsWith("Big Key Drop"));
          if (drop) dropStatus = locationStatuses[drop] ?? "unavailable";
        }
        result.set(dungeonId, dropStatus ?? "available");
        continue;
      }

      // For SK: the Standard escape guarantees the way to Zelda, so Hyrule Castle's key can't strand it
      if (!isBigKey && dungeonId === "hc" && this.state.settings.worldState === "standard") {
        result.set(dungeonId, "available");
        continue;
      }

      const gatedRegions = primaryGatedRegions.get(dungeonId) ?? new Set<string>();

      // For SK: if no SK-gated regions exist, everything is freely accessible
      if (!isBigKey && gatedRegions.size === 0) {
        result.set(dungeonId, "available");
        continue;
      }

      // For SK: if no keys are shuffled, all keys are in their fixed pot/drop locations
      // Chest keys are always shuffled; pot/drop keys only if their settings are enabled
      if (!isBigKey) {
        if (this.shuffledSmallKeyCount(dungeonId) === 0) {
          result.set(dungeonId, "available");
          continue;
        }
        // Every shuffled key has been collected, so none can be waiting in an unreachable location or
        // behind its own door
        if (this.allShuffledSmallKeysCollected(dungeonId)) {
          result.set(dungeonId, "available");
          continue;
        }
      }

      // Regions to exclude: the primary gated set, plus BK-gated when checking SK
      // (BK-gated regions are handled by BK inference separately)
      const excludedRegions = new Set(gatedRegions);
      if (!isBigKey) {
        const bkGated = this.dungeonBigKeyGatedRegions.get(dungeonId);
        if (bkGated) for (const r of bkGated) excludedRegions.add(r);
      }

      // Locations that may hold a shuffled key
      const isKeyCandidate = (locationName: string): boolean => {
        // Common exclusions (non-treasure locations)
        if (locationName === "Crystal_Switch") return false;
        if (locationName.endsWith("Boss Kill")) return false;
        if (locationName.endsWith("Prize")) return false;
        // TODO: Update when more pot/drop shuffles are enabled
        if (/Pot #\d+$/.test(locationName)) return false;
        if (/Enemy #\d+$/.test(locationName)) return false;
        // Key Drop/Pot Key: when their respective settings are off, these locations
        // have fixed keys and aren't part of the shuffle pool (applies to both BK and SK).
        if (locationName.includes("Key Drop") && this.state.settings.enemyDrop === "none") return false;
        if (locationName.endsWith("Pot Key") && !isPotteryKeyShuffle(this.state.settings.pottery)) return false;
        return true;
      };

      // Scan all non-gated treasure locations in this dungeon
      let allNonGatedReachable = true;
      let allReachableChecked = true; // Only used for BK
      let hasAnyNonGatedLocation = false;
      const unreachableLocations: string[] = [];

      for (const [regionName, regionLogic] of Object.entries(this.regions)) {
        if (regionLogic.type !== "Dungeon") continue;
        if (this.getDungeonIdFromRegion(regionName) !== dungeonId) continue;
        if (excludedRegions.has(regionName)) continue;
        if (!regionLogic.locations) continue;

        for (const locationName of Object.keys(regionLogic.locations)) {
          if (!isKeyCandidate(locationName)) continue;
          if (isBigKey && locationName.includes("Big Chest") && !["sp"].includes(dungeonId)) continue;

          hasAnyNonGatedLocation = true;
          const status = locationStatuses[locationName];
          if (!status || status === "unavailable") {
            allNonGatedReachable = false;
            unreachableLocations.push(locationName);
          } else if (isBigKey) {
            // BK tracks whether all reachable locations were checked
            const checkData = this.state.checks?.[locationName];
            if (!checkData?.checked) {
              allReachableChecked = false;
            }
          }
        }
      }

      // SK: a key may sit behind its own door when another (not yet usable) entry reaches that
      // area without keys, so while such a location is unchecked the key is not guaranteed.
      const behindOwnDoor = isBigKey
        ? []
        : [...(this.dungeonSmallKeyAltAccessRegions.get(dungeonId) ?? [])].flatMap((regionName) =>
            Object.keys(this.regions[regionName]?.locations ?? {}).filter((locationName) => isKeyCandidate(locationName) && !this.state.checks?.[locationName]?.checked),
          );

      if (behindOwnDoor.length > 0) {
        result.set(dungeonId, "possible");
        reasons?.set(dungeonId, `keyBehindOwnDoor|${dungeonId}|${behindOwnDoor.join(";")}`);
      } else if (!hasAnyNonGatedLocation || allNonGatedReachable) {
        result.set(dungeonId, "available");
      } else if (isBigKey && allReachableChecked) {
        // All reachable non-BK locations checked without finding BK → unreachable
        result.set(dungeonId, "unavailable");
      } else {
        result.set(dungeonId, "possible");
        reasons?.set(dungeonId, `keyUnreachable|${keyType}|${dungeonId}|${unreachableLocations.join(";")}`);
      }
    }

    return result;
  }

  /**
   * Re-evaluate exits registered for re-checking (unavailable / ool / possible
   * results). Routes through processExit so:
   * - already-reached destinations are upgraded (never downgraded) via updateIfBetter,
   * - Dungeon-type exits go through the portal/pendingDungeons path (with the
   *   discovery evaluator) instead of leaking interior regions into the BFS,
   * - exits self-manage their registration (dropped once fully "available").
   */
  private reevaluateBlockedExits(ctx: OverworldTraverserContext): boolean {
    let madeProgress = false;

    // Snapshot: processExit mutates ctx.blockedExits while we iterate.
    for (const { exitName, exit, from } of Array.from(ctx.blockedExits.values())) {
      if (!exit?.to) {
        ctx.blockedExits.delete(`${from}|${exitName}`);
        continue; // Severed exit, drop it
      }

      const fromRegionReachability = ctx.reachable.get(from);
      if (!fromRegionReachability) continue; // Wait until the source region is reached

      if (this.processExit(exitName, exit, from, fromRegionReachability, ctx)) {
        madeProgress = true;
      }
    }
    return madeProgress;
  }

  /**
   * In partial mode, discover all dungeon portals reachable with full inventory.
   * Portals found this way have entry status based on actual reachability —
   * "unavailable" if the player can't currently reach them.
   */
  private discoverAllPortals(ctx: OverworldTraverserContext): void {
    if (!this.allItemsEvaluator) return;

    // BFS with actual inventory to find truly reachable overworld regions
    const actuallyReachable = new Map<string, LinkState>();
    const actualQueue = ["Menu", "Flute Sky"];
    for (const r of actualQueue) actuallyReachable.set(r, "link");

    while (actualQueue.length > 0) {
      const current = actualQueue.shift()!;
      const regionLogic = this.regions[current];
      if (!regionLogic?.exits) continue;

      for (const [exitName, exit] of exitEntries(regionLogic)) {
        if (!exit?.to || exit.type === "Dungeon") continue;

        const evalCtx: EvaluationContext = {
          regionName: current,
          canReachRegion: (name: string) => (actuallyReachable.has(name) ? "available" : "unavailable"),
          canReachFromRegion: (source: string, target: string) => this.canReachFromRegion(source, target),
          effectiveWorldState: this.getEffectiveWorldState(current, exit.to),
        };
        const status = this.requirementEvaluator.evaluateWorldLogic(exit.requirements, evalCtx);

        if (status !== "unavailable" && !actuallyReachable.has(exit.to)) {
          const currentLink = actuallyReachable.get(current) ?? "link";
          const newLink = this.computeLinkStateForExit(currentLink, exit.type ?? "LightWorld", exitName, exit.to);
          actuallyReachable.set(exit.to, newLink);
          actualQueue.push(exit.to);
        }
      }
    }

    // BFS with all-items to find ALL dungeon portals.
    const visited = new Set<string>(["Menu", "Flute Sky"]);
    const queue = ["Menu", "Flute Sky"];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const regionLogic = this.regions[current];
      if (!regionLogic?.exits) continue;

      for (const [exitName, exit] of exitEntries(regionLogic)) {
        if (!exit?.to) continue;

        const evalCtx: EvaluationContext = {
          regionName: current,
          canReachRegion: (name: string) => (visited.has(name) ? "available" : "unavailable"),
          canReachFromRegion: (source: string, target: string) => this.canReachFromRegion(source, target),
          effectiveWorldState: this.getEffectiveWorldState(current, exit.to),
        };
        const status = this.allItemsEvaluator.evaluateWorldLogic(exit.requirements, evalCtx);
        if (status === "unavailable") continue;

        if (exit.type === "Dungeon") {
          const dungeonId = this.getDungeonIdFromPortal(exit.to);
          if (!dungeonId) continue;
          if (!ctx.allDiscoveredPortals.has(dungeonId)) {
            ctx.allDiscoveredPortals.set(dungeonId, new Map());
          }
          if (!ctx.allDiscoveredPortals.get(dungeonId)!.has(exit.to)) {
            // Status starts as "unavailable" — main BFS upgrades it. Link
            // state is computed from the actual-reachable source if known.
            const portalLink = actuallyReachable.has(current)
              ? this.computeLinkStateForExit(actuallyReachable.get(current) ?? "link", exit.type ?? "Dungeon", exitName, exit.to)
              : "link";
            ctx.allDiscoveredPortals.get(dungeonId)!.set(exit.to, {
              linkState: portalLink,
              status: "unavailable",
              keyCost: 0,
            });
          }
          continue;
        }

        if (!visited.has(exit.to)) {
          visited.add(exit.to);
          queue.push(exit.to);
        }
      }
    }
  }

  public traverse(): Map<string, RegionReachability> {
    this.routeCacheEnabled = false;
    this.routeResultCache.clear();
    this.routeSearchCache.clear();
    this.staticKeyRuntime.extraKeys = {};
    const ctx = this.initStartRegions();

    // In partial mode, first discover all reachable portals with all-items
    if (this.protection === "partial") {
      this.discoverAllPortals(ctx);
    }

    let madeProgress = true;
    // Region count when dungeons were last re-queued; counts regions added by dungeon traversals too
    let reachableAtRequeue = ctx.reachable.size;

    while (madeProgress) {
      madeProgress = false;

      while (ctx.queue.length > 0) {
        const current = ctx.queue.shift()!;
        const regionReachability = ctx.reachable.get(current)!;
        const regionLogic = this.regions[current];

        if (!regionLogic?.exits) continue;

        for (const [exitName, exit] of exitEntries(regionLogic)) {
          if (!exit?.to) continue; // Severed exit — skip
          this.processExit(exitName, exit, current, regionReachability, ctx);
        }
      }

      // If new regions were reached since the last re-queue (overworld BFS, or another dungeon's rooms,
      // e.g. Mire's rooms for the HMG Swamp rules), re-queue all known dungeons so their canReach
      // callbacks see the updated state.
      if (ctx.reachable.size > reachableAtRequeue && ctx.allDiscoveredPortals.size > 0) {
        reachableAtRequeue = ctx.reachable.size;
        for (const [dungeonId, portals] of ctx.allDiscoveredPortals) {
          if (!ctx.pendingDungeons.has(dungeonId)) {
            ctx.pendingDungeons.set(dungeonId, new Map(portals));
          }
        }
      }

      madeProgress = this.processPendingDungeons(ctx);

      if (this.reevaluateBlockedExits(ctx)) {
        madeProgress = true;
      }
    }
    // The reachable map is now at its fixed point — canReachFrom route
    // searches over it are stable and safe to memoize for the (much hotter)
    // location/entrance evaluation passes.
    this.routeCacheEnabled = true;
    return ctx.reachable;
  }
}
