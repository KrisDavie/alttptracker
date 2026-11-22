/**
 * DungeonTraverser — reachability + key logic for a single dungeon.
 *
 * On construction, pre-computes ExitMeta for every dungeon exit
 * (isSKDoor, isBKDoor, isPairedWithBK, isBidirectional, isOverworld).
 *
 * KEY-LOGIC PASSES (1 and 2 only run for wildSmallKeys === "wild"):
 *
 * 1. DIJKSTRA (minKeysUsed) — best-case keys to reach each region.
 *    Run as several seeded passes:
 *      - actual inventory, assuming BK (regionMinKeysUsed),
 *      - actual inventory without BK (regionMinKeysUsedNoBK; copied from the
 *        BK pass when the player has BK or in dangerous mode),
 *      - partial mode only: "contention" passes seeded from every dungeon
 *        entrance region with the all-items evaluator (…Contention maps), so
 *        door-counting reflects entrances/items the player COULD reach.
 *    Key doors are weight-1 edges; each pass iterates until convergence
 *    (canReach deps may resolve mid-pass).
 *
 * 2. BFS (maxKeysUsed) — worst-case keys per region.
 *    For each pending key door, defer it, explore everything else, then open
 *    it last; regions reachable only after that door get elevated maxKeysUsed.
 *    Partial mode runs once with all-items, then once with actual inventory
 *    (items can hide contention when an alternate path needs a missing item).
 *    maxKeysUsed is then propagated through canReach deps and parent→child edges.
 *
 * 3. FINAL BFS — per-region status (ALWAYS runs).
 *    Discovery BFS tracks per-crystal-state entry statuses. When wild keys are
 *    enabled, a fixed-point loop counts collectable keys by minKeys threshold
 *    and status becomes "unavailable" (keys < minKeys), "possible" (contention)
 *    or "available"; otherwise key status is "available".
 *
 * KEY CONCEPTS:
 * - Protection: "partial" assumes all items for key counting; "dangerous"
 *   uses actual inventory throughout.
 * - Bidirectional door pairs are canonically keyed "regionA|regionB" (sorted).
 * - Caches: exitMeta + smallKeysCache + findCanReachTargets memo are immutable
 *   for the lifetime of this instance (state is immutable per traverse pass).
 */

import { type CrystalSwitchState, type ExitLogic, type GameState, type LinkState, type LogicState, type LogicStatus, type RegionLogic, type WorldLogic } from "@/data/logic/logicTypes";
import type { LogicSet } from "./logicMapper";
import { RequirementEvaluator, type EvaluationContext, type StaticKeyRuntime } from "./requirementEvaluator";
import { getLogicStateForWorld, createAllItemsState, isBetterStatus, minimumStatus, combineLinkStates } from "./logicHelpers";
import { PriorityQueue } from "@datastructures-js/priority-queue";
import { OVERWORLD_REGION_TYPES, isPotteryKeyShuffle, DOOR_PREFIX_TO_DUNGEON, PORTAL_TO_DUNGEON } from "./dungeonConstants";
import { bunnyImpassableDoors, bunnyRevivableEntrances, superbunnyRevivableEntrances, swordSuperbunnyRevivableEntrances } from "@/data/logic/superbunnyLogic";

export interface DungeonRegionState {
  status: LogicStatus;
  linkState: LinkState;
  crystalStates: Set<CrystalSwitchState>;
  /** Sequence-break reason keys that caused this region to have "ool" status. */
  oolReasons?: string[];
}

export interface DungeonTraversalResult {
  regionStatuses: Map<string, DungeonRegionState>; // Internal region statuses
  externalExits: Map<string, { to: string; status: LogicStatus; linkState: LinkState; keysUsedToReach: number }>; // Dungeon -> Overworld exits
  /** Regions that only an entry the player can't use yet reaches without small keys: a key may be inside */
  smallKeyAltAccessRegions: Set<string>;
  /** Big key / small key gated regions for the key inference, computed on first call per key type (it's costly) */
  keyGating: (keyType: "bigKey" | "smallKey") => KeyGating;
}

export interface KeyGating {
  /** Regions only reachable via that key type's doors (small keys: from the usable entries) */
  gated: Set<string>;
  /** Gated regions reachable without the key through out-of-logic exits, with their reasons */
  oolAccess: Map<string, string[]>;
}

interface DungeonContext {
  reachable: Map<string, DungeonRegionState>;
  pendingKeyDoors: string[];
  /** Same contents as pendingKeyDoors — O(1) membership for the Dijkstra hot loop. */
  pendingKeyDoorSet: Set<string>;
  regionMaxKeysUsed: Map<string, number>;
  regionMinKeysUsed: Map<string, number>;
  regionMinKeysUsedNoBK: Map<string, number>;
  /** Min-keys map assuming BK, seeded from every internal entrance region (partial mode). */
  regionMinKeysUsedContention: Map<string, number>;
  /** Min-keys map without BK, seeded from every internal entrance region (partial mode). */
  regionMinKeysUsedNoBKContention: Map<string, number>;
  /**
   * Min-keys map seeded from every internal entrance region but evaluated with
   * the player's ACTUAL items (partial mode). Used to tell entrance-gated wings
   * (countable as entrance-shuffle contention) apart from item-gated wings that
   * the player couldn't enter even if the entrance were placed.
   */
  regionMinKeysUsedContentionActual: Map<string, number>;
  discoveredKeyLocations: Set<string>;
  totalKeysAvailable: number;
  /** reviveCap applied to each region (only "ool" when die-to-revive is needed in noglitches). */
  regionReviveCap: Map<string, LogicStatus>;
  /** Per-region accumulated ool reasons from entry traversal. */
  regionEntryOolReasons: Map<string, Set<string>>;
}

/** Pre-computed metadata for a single exit, avoiding repeated requirement parsing. */
interface ExitMeta {
  isSKDoor: boolean;
  isBKDoor: boolean;
  isPairedWithBK: boolean;   // SK door whose reverse side is a BK door (auto-opens)
  isBidirectional: boolean;  // SK door with a matching SK door on the reverse side
  isOverworld: boolean;      // exit leads to an overworld region
  isBunnyImpassable: boolean; // blocked for a bunny, e.g. pots or blocks must be lifted/pushed (OWR bunny_impassible_doors)
}

/**
 * Exit metadata shared across DungeonTraverser instances. The metadata is a
 * per-exit property of the (immutable) regions graph plus the world state —
 * it is identical for all 13 dungeons, so building it once per graph+worldState
 * saves 13 full-graph scans (with requirement-tree walks) per logic recompute.
 * WeakMap keyed on the regions object: the entry dies with the graph.
 */
interface SharedExitMeta {
  exitMeta: Map<string, ExitMeta>;
  exitToSourceRegion: Map<string, string>;
  /** Region name → its exits with metadata, built lazily (see getRegionExits) */
  regionExits: Map<string, RegionExit[]>;
}

/** An exit together with its metadata, so hot loops avoid Object.entries and string-keyed lookups. */
interface RegionExit {
  name: string;
  exit: ExitLogic[string];
  meta: ExitMeta;
}

const DEFAULT_EXIT_META: ExitMeta = { isSKDoor: false, isBKDoor: false, isPairedWithBK: false, isBidirectional: false, isOverworld: false, isBunnyImpassable: false };
const OVERWORLD_EXIT_META: ExitMeta = { ...DEFAULT_EXIT_META, isOverworld: true };
// Whether a rule references canReach (keyed by the rule object, shared by all traversers)
const dependsOnReachCache = new WeakMap<WorldLogic, boolean>();

// One shared single-state set per crystal state, for evaluation contexts (which only read them).
// Never mutate these; region state that collects crystal states uses its own sets.
const SINGLE_CRYSTAL_STATE: Record<CrystalSwitchState, Set<CrystalSwitchState>> = {
  orange: new Set(["orange"]),
  blue: new Set(["blue"]),
  unknown: new Set(["unknown"]),
};
const BOTH_CRYSTAL_STATES: Set<CrystalSwitchState> = new Set(["orange", "blue"]);
const sharedExitMetaCache = new WeakMap<object, Map<string, SharedExitMeta>>();

/** Per-graph cache of computeAllEntranceRegions results, keyed "dungeonId|entranceActive". */
const sharedEntranceRegionsCache = new WeakMap<object, Map<string, Set<string>>>();

export class DungeonTraverser {
  private state: GameState;
  private regions: Record<string, RegionLogic>;
  private dungeonId: string;
  private requirementEvaluator: RequirementEvaluator;
  private canReachOverworldRegion?: (regionName: string) => LogicStatus;
  private protection: "partial" | "dangerous";

  // Pre-computed exit metadata: "regionName|exitName" → ExitMeta
  private exitMeta: Map<string, ExitMeta> = new Map();
  // Cache for exit name → source region mapping
  private exitToSourceRegion: Map<string, string> = new Map();
  // Region name → exits with metadata (shared per graph + world state)
  private regionExits: Map<string, RegionExit[]> = new Map();
  // Cache for small keys per region (populated lazily, cleared never — state is immutable)
  private smallKeysCache: Map<string, string[]> = new Map();
  // Memo for findCanReachTargets: requirements object identity → resolved targets list.
  private canReachTargetsCache: WeakMap<object, string[]> = new WeakMap();

  private readonly actuallyHasBigKey: boolean;
  // Static key logic state shared with the overworld traverser (findable keys), if any
  private readonly staticKeyRuntime?: StaticKeyRuntime;
  // Overworld canReachFrom for requirements evaluated inside the dungeon (e.g. rescuing the old man)
  private readonly canReachFrom?: (sourceRegionName: string, targetRegionName: string) => LogicStatus;
  private readonly effectivelyHasBigKey: boolean;
  private readonly allEntranceRegions: Set<string>;

  constructor(
    state: GameState,
    logicSet: LogicSet,
    dungeonId: string,
    protection: "partial" | "dangerous" = "partial",
    staticKeyRuntime?: StaticKeyRuntime,
    canReachFrom?: (sourceRegionName: string, targetRegionName: string) => LogicStatus,
  ) {
    this.state = state;
    this.regions = logicSet.regions as Record<string, RegionLogic>;
    this.dungeonId = dungeonId;
    this.protection = protection;
    this.staticKeyRuntime = staticKeyRuntime;
    this.canReachFrom = canReachFrom;

    this.requirementEvaluator = new RequirementEvaluator(state, this.regions, { staticKeys: staticKeyRuntime, canReachFrom });

    this.actuallyHasBigKey = !state.settings.wildBigKeys || !!state.dungeons[dungeonId]?.bigKey;

    // Exit metadata depends only on the graph + worldState — share across
    // instances (all dungeons, and across recomputes while the graph object
    // is unchanged, e.g. item-only changes).
    let byMode = sharedExitMetaCache.get(this.regions);
    if (!byMode) {
      byMode = new Map();
      sharedExitMetaCache.set(this.regions, byMode);
    }
    const modeKey = state.settings.worldState;
    let shared = byMode.get(modeKey);
    if (!shared) {
      this.buildExitMetadata();
      shared = { exitMeta: this.exitMeta, exitToSourceRegion: this.exitToSourceRegion, regionExits: this.regionExits };
      byMode.set(modeKey, shared);
    } else {
      this.exitMeta = shared.exitMeta;
      this.exitToSourceRegion = shared.exitToSourceRegion;
      this.regionExits = shared.regionExits;
    }

    this.effectivelyHasBigKey = protection === "partial" || this.actuallyHasBigKey;

    // Entrance regions depend only on the graph + dungeonId + whether
    // entrance shuffle is active.
    let entranceCache = sharedEntranceRegionsCache.get(this.regions);
    if (!entranceCache) {
      entranceCache = new Map();
      sharedEntranceRegionsCache.set(this.regions, entranceCache);
    }
    const entranceKey = `${dungeonId}|${state.settings.entranceMode !== "none"}`;
    let entranceRegions = entranceCache.get(entranceKey);
    if (!entranceRegions) {
      entranceRegions = this.computeAllEntranceRegions();
      entranceCache.set(entranceKey, entranceRegions);
    }
    this.allEntranceRegions = entranceRegions;
  }

  /** Find every region this dungeon's entrances lead to (regardless of overworld link state). */
  private computeAllEntranceRegions(): Set<string> {
    const result = new Set<string>();
    const prefixes = Object.entries(DOOR_PREFIX_TO_DUNGEON)
      .filter(([, id]) => id === this.dungeonId)
      .map(([prefix]) => prefix);
    for (const regionLogic of Object.values(this.regions)) {
      if (!regionLogic.exits) continue;
      // Only consider portal regions: those with at least one exit back to
      // an overworld region. Excludes internal dungeon-to-dungeon plumbing.
      const hasOverworldExit = Object.values(regionLogic.exits).some(
        (e) => e.type !== undefined && OVERWORLD_REGION_TYPES.has(e.type),
      );
      if (!hasOverworldExit) continue;
      for (const exit of Object.values(regionLogic.exits)) {
        if (exit.type !== "Dungeon" || !exit.to) continue;
        if (prefixes.some((p) => exit.to!.startsWith(p))) {
          result.add(exit.to);
        }
      }
    }

    // Also identify portal regions directly by name. This catches portals whose
    // entrance exit has been severed by entrance shuffle (so `exit.to` above is
    // null) and portals whose region name isn't matched by the door prefixes
    // (e.g. "Hyrule Castle South Portal"). A portal is a dungeon-side region
    // (non-overworld) that still exposes an overworld-typed return exit.
    //
    // Only in entrance shuffle: these represent entrances the player could have
    // linked but hasn't. In vanilla the player is restricted to the actual
    // entrance, so seeding every portal would over-inflate key contention.
    if (this.state.settings.entranceMode !== "none") {
      const portalPrefixes = Object.entries(PORTAL_TO_DUNGEON)
        .filter(([, id]) => id === this.dungeonId)
        .map(([prefix]) => prefix);
      for (const [regionName, regionLogic] of Object.entries(this.regions)) {
        if (!regionLogic.exits) continue;
        // Dungeon rooms only: "Hyrule Castle Secret Entrance" (Uncle's cave) matches the prefix but is a cave
        if (regionLogic.type !== "Dungeon") continue;
        if (!portalPrefixes.some((p) => regionName.startsWith(p))) continue;
        const hasOverworldExit = Object.values(regionLogic.exits).some(
          (e) => e.type !== undefined && OVERWORLD_REGION_TYPES.has(e.type),
        );
        if (hasOverworldExit) result.add(regionName);
      }
    }
    return result;
  }

  /** Pre-compute exit metadata for all dungeon regions once. */
  private buildExitMetadata(): void {
    // First pass: build SK/BK flags and source region map
    for (const [regionName, regionLogic] of Object.entries(this.regions)) {
      if (regionLogic.type !== "Dungeon" || !regionLogic.exits) continue;
      for (const [exitName, exit] of Object.entries(regionLogic.exits)) {
        if (!exit?.to) continue;
        this.exitToSourceRegion.set(exitName, regionName);
        const reqs = getLogicStateForWorld(this.state, exit.requirements);
        // Single tree-walk to detect both key types.
        const { isSK, isBK } = this.detectKeyTypes(reqs);
        const isOW = OVERWORLD_REGION_TYPES.has(this.regions[exit.to]?.type || "");
        this.exitMeta.set(`${regionName}|${exitName}`, {
          isSKDoor: isSK,
          isBKDoor: isBK,
          isPairedWithBK: false,
          isBidirectional: false,
          isOverworld: isOW,
          isBunnyImpassable: bunnyImpassableDoors.has(exitName),
        });
      }
    }
    // Second pass: compute paired/bidirectional using the flags from pass 1
    for (const [regionName, regionLogic] of Object.entries(this.regions)) {
      if (regionLogic.type !== "Dungeon" || !regionLogic.exits) continue;
      for (const [exitName, exit] of Object.entries(regionLogic.exits)) {
        if (!exit?.to) continue;
        const meta = this.exitMeta.get(`${regionName}|${exitName}`);
        if (!meta || !meta.isSKDoor) continue;
        const targetLogic = this.regions[exit.to];
        if (!targetLogic?.exits) continue;
        for (const [reverseExitName, reverseExit] of Object.entries(targetLogic.exits)) {
          if (reverseExit.to !== regionName) continue;
          const reverseMeta = this.exitMeta.get(`${exit.to}|${reverseExitName}`);
          if (reverseMeta?.isBKDoor) meta.isPairedWithBK = true;
          if (reverseMeta?.isSKDoor) meta.isBidirectional = true;
        }
      }
    }
  }

  /** Get cached exit metadata. Falls back to safe defaults for unknown exits. */
  private getExitMeta(regionName: string, exitName: string): ExitMeta {
    const meta = this.exitMeta.get(`${regionName}|${exitName}`);
    if (meta) return meta;
    // Metadata is precomputed for dungeon rooms only; an exit from anywhere else into the overworld must
    // still end the dungeon traversal there
    const to = this.regions[regionName]?.exits?.[exitName]?.to;
    return to && OVERWORLD_REGION_TYPES.has(this.regions[to]?.type ?? "") ? OVERWORLD_EXIT_META : DEFAULT_EXIT_META;
  }

  /** A region's exits with their metadata (cached; the graph is never mutated after it is built). */
  private getRegionExits(regionName: string): RegionExit[] {
    let list = this.regionExits.get(regionName);
    if (!list) {
      list = Object.entries(this.regions[regionName]?.exits ?? {}).map(([name, exit]) => ({ name, exit, meta: this.getExitMeta(regionName, name) }));
      this.regionExits.set(regionName, list);
    }
    return list;
  }

  /**
   * If the player is superbunny in a room that allows die-to-revive, they can
   * die and respawn as Link, gaining full Link abilities from that room onward.
   * Returns the effective link state and a status cap (ool in noglitches, available otherwise).
   */
  private getDieReviveState(regionName: string, linkState: LinkState): { linkState: LinkState; reviveCap: LogicStatus } {
    if (linkState !== "superbunny") return { linkState, reviveCap: "available" };

    const canRevive =
      bunnyRevivableEntrances.has(regionName) ||
      superbunnyRevivableEntrances.has(regionName) ||
      (swordSuperbunnyRevivableEntrances.has(regionName) && this.state.items.sword.amount > 1);

    if (!canRevive) return { linkState: "superbunny", reviveCap: "available" };

    const reviveCap: LogicStatus = this.state.settings.logicMode === "noglitches" ? "ool" : "available";
    return { linkState: "link", reviveCap };
  }

  public traverse(
    entryRegions: Map<string, { linkState: LinkState }>,
    entryStatus: Map<string, LogicStatus>,
    inventoryKeys: number,
    entryKeyCost: Map<string, number> = new Map(),
    canReachOverworldRegion?: (regionName: string) => LogicStatus,
    entryOolReasons?: Map<string, string[]>,
  ): DungeonTraversalResult {
    // For Dijkstra (minKeys), penalize unavailable entries so they don't
    // provide cheap best-case paths. BFS maxKeys still uses all entries at
    // original keyCost so worst-case contention sees all doors.
    const dijkstraKeyCost = new Map(entryKeyCost);
    if (this.state.settings.wildSmallKeys === "wild") {
      for (const [name] of entryRegions) {
        if (entryStatus.get(name) === "unavailable") {
          dijkstraKeyCost.set(name, 100);
        }
      }
    }

    const ctx = this.initializeDungeonContext(entryRegions, inventoryKeys, dijkstraKeyCost);

    this.canReachOverworldRegion = canReachOverworldRegion;

    // Key counting uses all-items (partial) or actual inventory (dangerous)
    const keyCountingState = this.protection === "partial" ? createAllItemsState(this.state) : this.state;
    const keyCountingEvaluator = new RequirementEvaluator(keyCountingState, this.regions, {
      staticKeys: this.staticKeyRuntime,
      assumeAllStaticKeys: this.protection === "partial",
    });
    this.requirementEvaluator = new RequirementEvaluator(this.state, this.regions, { staticKeys: this.staticKeyRuntime, canReachFrom: this.canReachFrom });

    if (this.state.settings.wildSmallKeys === "wild") {
      // Pass 1: Dijkstra with actual inventory, assuming big key for door discovery
      this.dijkstraMinKeys(ctx, entryRegions, dijkstraKeyCost, this.requirementEvaluator, true);

      // Pass 2 (if needed): Dijkstra without big key for accurate minKeysUsedNoBK
      const actuallyHasBigKey = this.actuallyHasBigKey;
      if (!actuallyHasBigKey && this.protection === "partial") {
        this.dijkstraMinKeys(ctx, entryRegions, dijkstraKeyCost, this.requirementEvaluator, false);
      } else {
        DungeonTraverser.copyMap(ctx.regionMinKeysUsed, ctx.regionMinKeysUsedNoBK);
      }

      // Pass 3 (partial mode): contention dijkstra seeded from every internal
      // entrance region with the all-items evaluator. Drives door-counting so
      // worst-case key spending reflects items/entrances the player may have.
      if (this.protection === "partial") {
        const contentionEntries = new Map<string, { linkState: LinkState }>(entryRegions);
        const contentionKeyCost = new Map<string, number>(dijkstraKeyCost);
        for (const regionName of this.allEntranceRegions) {
          if (!contentionEntries.has(regionName)) {
            contentionEntries.set(regionName, { linkState: "link" });
            contentionKeyCost.set(regionName, 0);
          }
        }
        this.dijkstraMinKeys(ctx, contentionEntries, contentionKeyCost, keyCountingEvaluator, true, ctx.regionMinKeysUsedContention, true);
        if (!actuallyHasBigKey) {
          this.dijkstraMinKeys(ctx, contentionEntries, contentionKeyCost, keyCountingEvaluator, false, ctx.regionMinKeysUsedNoBKContention, false);
        } else {
          DungeonTraverser.copyMap(ctx.regionMinKeysUsedContention, ctx.regionMinKeysUsedNoBKContention);
        }
        // All-entrances reachability with ACTUAL items, so entrance-shuffle
        // contention can exclude wings the player couldn't enter anyway (e.g.
        // hammer-gated) even if their entrance were placed.
        this.dijkstraMinKeys(ctx, contentionEntries, contentionKeyCost, this.requirementEvaluator, true, ctx.regionMinKeysUsedContentionActual, false);
      } else {
        // Dangerous mode: contention map mirrors actual-inventory map.
        DungeonTraverser.copyMap(ctx.regionMinKeysUsed, ctx.regionMinKeysUsedContention);
        DungeonTraverser.copyMap(ctx.regionMinKeysUsedNoBK, ctx.regionMinKeysUsedNoBKContention);
      }

      // BFS maxKeys: reset entry regions to original keyCost (not penalized)
      for (const [regionName] of entryRegions) {
        ctx.regionMaxKeysUsed.set(regionName, entryKeyCost.get(regionName) ?? 0);
      }
      this.bfsMaxKeys(ctx, entryRegions, entryKeyCost, keyCountingEvaluator);
      // In partial mode, also run bfsMaxKeys with the player's actual inventory.
      // The all-items pass can mask contention when items (e.g. hookshot) open
      // alternate paths the actual player can't take. Taking max ensures
      // worst-case key spending is reflected even when items are missing.
      if (this.protection === "partial") {
        this.bfsMaxKeys(ctx, entryRegions, entryKeyCost, this.requirementEvaluator);
      }
      this.propagateMaxKeysThroughCanReach(ctx);

      // Default maxKeysUsed = minKeysUsed for regions with no key door choices
      for (const [regionName, minKeys] of ctx.regionMinKeysUsed) {
        if (!ctx.regionMaxKeysUsed.has(regionName)) {
          ctx.regionMaxKeysUsed.set(regionName, minKeys);
        }
      }
    }

    // Compile final reachable regions with statuses
    this.finalBFS(ctx, entryRegions, entryStatus, inventoryKeys, keyCountingEvaluator, entryOolReasons);

    // Collect external exits (dungeon -> overworld)
    const externalExits = new Map<string, { to: string; status: LogicStatus; linkState: LinkState; keysUsedToReach: number }>();
    for (const [regionName, regionState] of ctx.reachable) {
      const regionLogic = this.regions[regionName];
      const minKeysForRegion = ctx.regionMinKeysUsed.get(regionName) ?? 0;
      if (regionLogic?.exits) {
        for (const { name: exitName, exit, meta } of this.getRegionExits(regionName)) {
          if (!exit.to) continue;
          if (!meta.isOverworld) continue;
          const exitStatus = this.requirementEvaluator.evaluateWorldLogic(exit.requirements, {
            regionName,
            dungeonId: this.dungeonId,
            linkState: regionState.linkState,
            crystalStates: regionState.crystalStates,
            canReachRegion: (target: string) => {
              if (ctx.reachable.has(target)) return ctx.reachable.get(target)!.status;
              return canReachOverworldRegion?.(target) ?? "available";
            },
          });
          if (exitStatus === "unavailable") continue;
          externalExits.set(exitName, {
            to: exit.to,
            status: minimumStatus(regionState.status, exitStatus),
            linkState: regionState.linkState,
            keysUsedToReach: minKeysForRegion,
          });
        }
      }
    }

    return {
      regionStatuses: ctx.reachable,
      externalExits,
      smallKeyAltAccessRegions: this.computeSmallKeyAltAccess(ctx, entryRegions, entryStatus),
      keyGating: this.computeKeyGatedRegions(ctx, entryRegions, entryStatus, keyCountingEvaluator),
    };
  }

  /** Regions reachable from the entries by layout alone: every exit passes except the skipped key door type. */
  private structurallyReachableWithout(ctx: DungeonContext, entryRegions: Map<string, { linkState: LinkState }>, entryStatus: Map<string, LogicStatus>, skipBKDoors: boolean, usableEntriesOnly: boolean): Set<string> {
    const reached = new Set<string>();
    const queue: string[] = [];
    for (const [regionName] of entryRegions) {
      if (usableEntriesOnly && entryStatus.get(regionName) === "unavailable") continue;
      if (ctx.reachable.has(regionName)) {
        reached.add(regionName);
        queue.push(regionName);
      }
    }
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const { exit, meta } of this.getRegionExits(current)) {
        if (!exit.to) continue;
        if (meta.isOverworld || !ctx.reachable.has(exit.to) || reached.has(exit.to)) continue;
        if (skipBKDoors ? meta.isBKDoor : meta.isSKDoor) continue;
        reached.add(exit.to);
        queue.push(exit.to);
      }
    }
    return reached;
  }

  /**
   * Small key doors' regions that only an entry the player can't use yet reaches without small keys
   * (e.g. HC Secret Room via the Sanctuary Grave drop without a glove): the key may be inside.
   */
  private computeSmallKeyAltAccess(ctx: DungeonContext, entryRegions: Map<string, { linkState: LinkState }>, entryStatus: Map<string, LogicStatus>): Set<string> {
    const usable = this.structurallyReachableWithout(ctx, entryRegions, entryStatus, false, true);
    const altAccess = new Set<string>();
    for (const regionName of this.structurallyReachableWithout(ctx, entryRegions, entryStatus, false, false)) {
      if (!usable.has(regionName)) altAccess.add(regionName);
    }
    return altAccess;
  }

  /**
   * Regions behind big key / small key doors, for the key inference of non-wild keys. Rooms are first
   * classified by layout (behind a key door or not). Then, with what the player can actually do (items,
   * crystal state): rooms reachable without the key are not gated, counting small key doors that the
   * dungeon's fixed keys (unshuffled key drops and pot keys) always open (enough of them for every door
   * the key-counting inventory could reach, as in the key contention analysis); rooms reachable only with it
   * are gated, even if the layout has a way around that needs items the player lacks (Ice Palace's
   * hookshot balcony). Rooms the player can't reach either way stay classified by layout.
   * Gated rooms reachable without the key through out-of-logic exits come with those exits' reasons.
   */
  private computeKeyGatedRegions(
    ctx: DungeonContext,
    entryRegions: Map<string, { linkState: LinkState }>,
    entryStatus: Map<string, LogicStatus>,
    keyCountingEvaluator: RequirementEvaluator,
  ): (keyType: "bigKey" | "smallKey") => KeyGating {
    // Whether an exit's rule can change as more rooms are reached (canReach), so a failed one is retried
    const dependsOnReach = (requirements: WorldLogic): boolean => {
      let cached = dependsOnReachCache.get(requirements);
      if (cached === undefined) {
        cached = JSON.stringify(requirements).includes("canReach|");
        dependsOnReachCache.set(requirements, cached);
      }
      return cached;
    };

    // Regions reachable without passing the given key door type. With allowOol, also through
    // out-of-logic exits: those regions map to the reasons of the exits on the way (empty when the
    // region is reachable in logic).
    const searches = new Map<string, Map<string, Set<string>>>();
    const allEntriesUsable = [...entryRegions.keys()].every((regionName) => entryStatus.get(regionName) !== "unavailable");
    const reachWithout = (doorType: "bigKey" | "smallKey" | "none", usableEntriesOnly: boolean, allowOol: boolean): Map<string, Set<string>> => {
      const searchKey = `${doorType}|${usableEntriesOnly && !allEntriesUsable}|${allowOol}`;
      if (!searches.has(searchKey)) searches.set(searchKey, search(doorType, usableEntriesOnly, allowOol));
      return searches.get(searchKey)!;
    };
    const search = (doorType: "bigKey" | "smallKey" | "none", usableEntriesOnly: boolean, allowOol: boolean): Map<string, Set<string>> => {
      const reached = new Map<string, Set<string>>(); // "region|crystalState" -> reasons
      const regions = new Map<string, Set<string>>();
      const queue: string[] = [];
      const visit = (region: string, crystalState: CrystalSwitchState, reasons: Set<string>) => {
        const key = `${region}|${crystalState}`;
        const existing = reached.get(key);
        // Reached again: only an in-logic path to an out-of-logic room changes anything
        if (existing && (existing.size === 0 || reasons.size > 0)) return;
        reached.set(key, reasons);
        queue.push(key);
        if (!regions.has(region) || regions.get(region)!.size > reasons.size) regions.set(region, reasons);
      };
      const evaluate = (requirements: WorldLogic, region: string, crystalState: CrystalSwitchState, reasons: Set<string>): LogicStatus =>
        this.requirementEvaluator.evaluateWorldLogic(requirements, {
          regionName: region,
          dungeonId: this.dungeonId,
          crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
          linkState: ctx.reachable.get(region)?.linkState ?? "link",
          assumeSmallKey: true,
          assumeBigKey: doorType !== "bigKey",
          reasons,
          canReachRegion: (target: string) => {
            if (this.regions[target]?.type !== "Dungeon") return this.canReachOverworldRegion?.(target) ?? "available";
            const targetReasons = regions.get(target);
            if (!targetReasons) return "unavailable";
            // Only reached out of logic: so is whatever needs it
            for (const reason of targetReasons) reasons.add(reason);
            return targetReasons.size > 0 ? "ool" : "available";
          },
        });
      const passes = (status: LogicStatus) => status === "available" || (allowOol && status !== "unavailable" && status !== "information");

      // Tries an exit from a reached state; returns false if it may pass later (canReach)
      const keyDoors = new Map<string, { to: string; crystalState: CrystalSwitchState; reasons: Set<string> }[]>();
      const openedDoors = new Set<string>();
      const tryExit = (region: string, crystalState: CrystalSwitchState, pathReasons: Set<string>, exit: ExitLogic[string], meta: ExitMeta): boolean => {
        const exitReasons = new Set<string>();
        const status = evaluate(exit.requirements, region, crystalState, exitReasons);
        if (!passes(status)) return !dependsOnReach(exit.requirements);
        const reasons = status === "ool" ? new Set([...pathReasons, ...exitReasons]) : pathReasons;
        if (doorType === "smallKey" && meta.isSKDoor) {
          const pairKey = this.getDoorPairKey(region, exit.to!);
          if (!openedDoors.has(pairKey)) {
            if (!keyDoors.has(pairKey)) keyDoors.set(pairKey, []);
            keyDoors.get(pairKey)!.push({ to: exit.to!, crystalState, reasons });
            return true;
          }
        }
        visit(exit.to!, crystalState, reasons);
        return true;
      };

      for (const [regionName] of entryRegions) {
        if (usableEntriesOnly && entryStatus.get(regionName) === "unavailable") continue;
        if (ctx.reachable.has(regionName)) visit(regionName, "orange", new Set());
      }
      const retry: { region: string; crystalState: CrystalSwitchState; exit: ExitLogic[string]; meta: ExitMeta }[] = [];
      for (;;) {
        while (queue.length > 0) {
          const key = queue.shift()!;
          const pathReasons = reached.get(key)!;
          const [region, crystalState] = key.split("|") as [string, CrystalSwitchState];
          for (const { exit, meta } of this.getRegionExits(region)) {
            if (!exit.to || meta.isOverworld || !ctx.reachable.has(exit.to)) continue;
            if (doorType === "bigKey" && meta.isBKDoor) continue;
            if (!tryExit(region, crystalState, pathReasons, exit, meta)) retry.push({ region, crystalState, exit, meta });
          }
          if (this.hasCrystalSwitch(region)) {
            const switchCtx = { regionName: region, dungeonId: this.dungeonId, crystalStates: SINGLE_CRYSTAL_STATE[crystalState], linkState: ctx.reachable.get(region)?.linkState ?? "link" };
            if (this.canHitCrystalSwitch(region, switchCtx)) visit(region, this.toggleCrystalState(crystalState), pathReasons);
          }
        }
        // Exits waiting on canReach: retry once more rooms are reached
        const regionCount = regions.size;
        for (let i = retry.length - 1; i >= 0; i--) {
          const { region, crystalState, exit, meta } = retry[i];
          if (tryExit(region, crystalState, reached.get(`${region}|${crystalState}`)!, exit, meta)) retry.splice(i, 1);
        }
        if (queue.length > 0 || regions.size > regionCount) continue;
        if (doorType !== "smallKey" || keyDoors.size === 0) break;

        // Fixed keys reached so far open the small key doors reached so far, as long as there are enough
        // for every door the key-counting inventory (all items in partial mode) could reach from here:
        // otherwise which door gets a key is the player's choice, so none is guaranteed
        const reachableDoors = new Set(openedDoors);
        {
          const seen = new Set([...regions].filter(([, reasons]) => reasons.size === 0).map(([region]) => region));
          const queue = [...seen];
          while (queue.length > 0) {
            const region = queue.shift()!;
            for (const { exit, meta } of this.getRegionExits(region)) {
              if (!exit.to || meta.isOverworld || !ctx.reachable.has(exit.to)) continue;
              const status = keyCountingEvaluator.evaluateWorldLogic(exit.requirements, {
                regionName: region,
                dungeonId: this.dungeonId,
                crystalStates: BOTH_CRYSTAL_STATES,
                linkState: "link",
                assumeSmallKey: true,
                assumeBigKey: true,
                canReachRegion: () => "available",
              });
              if (status !== "available") continue; // in logic only, as the key contention analysis
              const pairKey = meta.isSKDoor ? this.getDoorPairKey(region, exit.to) : undefined;
              if (pairKey && !openedDoors.has(pairKey)) {
                reachableDoors.add(pairKey);
                continue;
              }
              if (!seen.has(exit.to)) {
                seen.add(exit.to);
                queue.push(exit.to);
              }
            }
          }
        }
        let fixedKeys = 0;
        for (const [region, regionReasons] of regions) {
          if (regionReasons.size > 0) continue; // only keys reachable in logic
          for (const [locationName, location] of Object.entries(this.regions[region]?.locations ?? {})) {
            if (!this.isKeyLocation(locationName)) continue;
            const states = (["orange", "blue"] as const).filter((state) => reached.get(`${region}|${state}`)?.size === 0);
            if (states.some((state) => evaluate(location.requirements, region, state, new Set()) === "available")) fixedKeys++;
          }
        }
        // (doors reached only out of logic are left closed and don't count)
        const newDoors = [...keyDoors].filter(([pairKey, sides]) => !openedDoors.has(pairKey) && sides.some(({ reasons }) => reasons.size === 0));
        if (newDoors.length === 0 || fixedKeys < reachableDoors.size) break;
        for (const [pairKey, sides] of newDoors) {
          openedDoors.add(pairKey);
          for (const { to, crystalState, reasons } of sides) visit(to, crystalState, reasons);
        }
      }
      return regions;
    };

    // Layout first, then what the player can actually do (see above). Each key type is only computed
    // when asked for.
    const gatedFor = (structural: Set<string>, withKeys: Map<string, Set<string>>, withoutKeys: Map<string, Set<string>>, regionName: string): boolean =>
      !withoutKeys.has(regionName) && (!structural.has(regionName) || withKeys.has(regionName));
    const compute = (keyType: "bigKey" | "smallKey"): KeyGating => {
      // Small keys are gated relative to the entries the player can use now
      const usableEntriesOnly = keyType === "smallKey";
      const structural = this.structurallyReachableWithout(ctx, entryRegions, entryStatus, keyType === "bigKey", usableEntriesOnly);
      const withKeys = reachWithout("none", usableEntriesOnly, false);
      const withoutKeys = reachWithout(keyType, usableEntriesOnly, true);
      const withoutKeysInLogic = new Map([...withoutKeys].filter(([, reasons]) => reasons.size === 0));
      const gating: KeyGating = { gated: new Set(), oolAccess: new Map() };
      for (const regionName of ctx.reachable.keys()) {
        if (!gatedFor(structural, withKeys, withoutKeysInLogic, regionName)) continue;
        gating.gated.add(regionName);
        const reasons = withoutKeys.get(regionName);
        if (reasons) gating.oolAccess.set(regionName, [...reasons]);
      }
      return gating;
    };
    const results = new Map<string, KeyGating>();
    return (keyType) => {
      if (!results.has(keyType)) results.set(keyType, compute(keyType));
      return results.get(keyType)!;
    };
  }

  private dijkstraMinKeys(ctx: DungeonContext, entryRegions: Map<string, { linkState: LinkState }>, entryKeyCost: Map<string, number>, evaluator: RequirementEvaluator, assumeBigKey: boolean = true, targetMap?: Map<string, number>, collectPendingDoors: boolean = true) {
    // Dijkstra with key doors as weight-1 edges. Iterates until convergence
    // (canReach deps may depend on regions discovered in the same pass).
    // Updates regionMinKeysUsed (assumeBigKey=true) or regionMinKeysUsedNoBK (false),
    // or targetMap if provided.
    let previousRegionCount = 0;
    let iterations = 0;
    const maxIterations = 10;

    // Decide which map to update based on assumeBigKey (or use provided target map)
    const minKeysMap = targetMap ?? (assumeBigKey ? ctx.regionMinKeysUsed : ctx.regionMinKeysUsedNoBK);

    while (iterations < maxIterations) {
      iterations++;
      const visited = new Set<string>();
      // Canonically keyed door pairs ("regionA|regionB", sorted). A bidirectional
      // door is "already opened" only if unlocked from the other side.
      const openedDoorPairs = new Set<string>();
      const pq = new PriorityQueue<{ region: string; crystalState: CrystalSwitchState; keysUsed: number; fromRegion?: string; usedKey?: boolean }>((a, b) => a.keysUsed - b.keysUsed);

      for (const [regionName] of entryRegions) {
        const startKeyCost = entryKeyCost.get(regionName) ?? 0;
        pq.enqueue({ region: regionName, crystalState: "orange", keysUsed: startKeyCost, fromRegion: undefined, usedKey: false });
      }

      while (!pq.isEmpty()) {
        const { region, crystalState, keysUsed, fromRegion, usedKey } = pq.dequeue()!;
        const visitKey = `${region}|${crystalState}`;
        if (visited.has(visitKey)) continue;
        visited.add(visitKey);

        // Record that we opened this door pair (if we spent a key to get here)
        if (usedKey && fromRegion) {
          openedDoorPairs.add(this.getDoorPairKey(fromRegion, region));
        }

        const regionState = ctx.reachable.get(region);
        const regionLogic = this.regions[region];
        if (!regionLogic) continue;

        // Only update minKeysUsed if we found a better path
        const existingMinKeys = minKeysMap.get(region);
        if (existingMinKeys === undefined || keysUsed < existingMinKeys) {
          minKeysMap.set(region, keysUsed);
        }

        if (regionLogic.exits) {
          for (const { name: exitName, exit, meta } of this.getRegionExits(region)) {
            if (!exit.to) continue;
            if (meta.isOverworld) continue;

            // For bidirectional SK doors, check if already opened from other side.
            const doorAlreadyOpened = meta.isBidirectional && openedDoorPairs.has(this.getDoorPairKey(region, exit.to));
            const countsAsKeyDoor = meta.isSKDoor && !meta.isPairedWithBK && !doorAlreadyOpened;

            // Collect pending doors for BFS (first pass only, real key-consuming doors)
            if (collectPendingDoors && assumeBigKey && meta.isSKDoor && !meta.isPairedWithBK && !ctx.pendingKeyDoorSet.has(exitName)) {
              ctx.pendingKeyDoorSet.add(exitName);
              ctx.pendingKeyDoors.push(exitName);
            }

            let canReachKeyCost = 0;
            const hasBigKey = assumeBigKey && this.effectivelyHasBigKey;

            const status = evaluator.evaluateWorldLogic(exit.requirements, {
              regionName: region,
              dungeonId: this.dungeonId,
              crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
              linkState: regionState?.linkState ?? "link",
              assumeSmallKey: meta.isSKDoor,
              assumeBigKey: hasBigKey,
              canReachRegion: (targetRegion: string) => {
                if (this.regions[targetRegion]?.type === "Dungeon") {
                  const targetMinKeys = minKeysMap.get(targetRegion);
                  if (targetMinKeys !== undefined) {
                    canReachKeyCost = Math.max(canReachKeyCost, targetMinKeys);
                    return "available";
                  }
                  if (visited.has(`${targetRegion}|orange`) || visited.has(`${targetRegion}|blue`)) {
                    return "available";
                  }
                  return "unavailable";
                }
                return "available"; // Overworld regions assumed reachable
              },
            });

            // Effective key cost = max(current + door cost, canReach key cost)
            const baseNextKeys = keysUsed + (countsAsKeyDoor ? 1 : 0);
            const nextKeys = Math.max(baseNextKeys, canReachKeyCost);

            if (status !== "unavailable") {
              pq.enqueue({ region: exit.to, crystalState, keysUsed: nextKeys, fromRegion: region, usedKey: countsAsKeyDoor });
            }
          }
        }

        if (this.hasCrystalSwitch(region)) {
          if (
            this.canHitCrystalSwitch(region, {
              regionName: region,
              dungeonId: this.dungeonId,
              crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
              linkState: regionState?.linkState ?? "link",
            })
          ) {
            pq.enqueue({ region, crystalState: this.toggleCrystalState(crystalState), keysUsed, fromRegion: undefined, usedKey: false });
          }
        }
      }

      const currentRegionCount = minKeysMap.size;
      if (currentRegionCount === previousRegionCount) {
        break;
      }
      previousRegionCount = currentRegionCount;
    }
  }

  private bfsMaxKeys(ctx: DungeonContext, entryRegions: Map<string, { linkState: LinkState }>, entryKeyCost: Map<string, number>, evaluator: RequirementEvaluator) {
    // BFS that defers each key door in turn to find worst-case key costs.
    // For each pending door, we explore everything else first, then open that door last.
    // Regions found only after opening the deferred door get maxKeysUsed set.

    // Pre-compute regions reachable from entries WITHOUT opening any key door.
    // These have maxKeysUsed = 0 because they need no key commitment.
    const regionsReachableBeforeAnyDoor = this.computeRegionsReachableWithoutKeys(entryRegions, entryKeyCost, evaluator);

    // Pre-compute adjacency graph once for all preComputeReachableWithout calls.
    const { adj: reachableAdj, entrySet: reachableEntrySet } = this.preComputeReachableWithoutAdj(ctx, entryRegions, entryKeyCost, evaluator);

    for (const pendingKeyDoor of ctx.pendingKeyDoors) {
      // Pre-compute reachability WITHOUT the deferred door to prevent
      // circular canReach dependencies from inflating maxKeysUsed.
      const reachableWithoutDeferred = this.preComputeReachableWithout(pendingKeyDoor, reachableAdj, reachableEntrySet);

      interface ExitQueueItem {
        from: string;
        exitName: string;
        to: string;
        crystalState: CrystalSwitchState;
        priority: number;
        isKeyDoor: boolean;
      }

      const exitQueue = new PriorityQueue<ExitQueueItem>((a, b) => a.priority - b.priority);

      // Only start from primary entry portals (keyCost=0)
      for (const [regionName] of entryRegions) {
        const startKeyCost = entryKeyCost.get(regionName) ?? 0;
        if (startKeyCost > 0) continue; // Skip secondary portals for maxKeysUsed
        exitQueue.enqueue({
          from: "entry",
          exitName: "entry",
          to: regionName,
          crystalState: "orange",
          priority: startKeyCost,
          isKeyDoor: false,
        });
      }

      const visited = new Set<string>();
      const openedDoorPairs = new Set<string>();
      let deferred = false;
      let doorPassed = false;
      let deferredExit: ExitQueueItem | null = null;
      // Track regions reachable WITHOUT opening the deferred door
      let regionsReachableWithoutDeferredDoor: Set<string> | null = null;
      // Track regions we've already set maxKeysUsed for in THIS iteration
      const regionsSetThisIteration = new Set<string>();

      // Start keysUsed at the minimum entry key cost
      let minEntryKeyCost = Infinity;
      for (const [regionName] of entryRegions) {
        const keyCost = entryKeyCost.get(regionName) ?? 0;
        if (keyCost < minEntryKeyCost) minEntryKeyCost = keyCost;
      }
      let keysUsed = minEntryKeyCost === Infinity ? 0 : minEntryKeyCost;
      while (!exitQueue.isEmpty()) {
        const item = exitQueue.dequeue()!;
        const { from, exitName, to: region, crystalState, isKeyDoor } = item;

        const doorKey = this.getDoorPairKey(from, region);

        if (isKeyDoor && pendingKeyDoor === exitName && !deferred && !openedDoorPairs.has(doorKey)) {
          deferredExit = item;
          continue;
        }

        if (isKeyDoor && !openedDoorPairs.has(doorKey)) {
          openedDoorPairs.add(doorKey);
          keysUsed++;
        }

        const visitKey = `${region}|${crystalState}`;
        if (!visited.has(visitKey)) {
          visited.add(visitKey);

          const regionState = ctx.reachable.get(region);
          const regionLogic = this.regions[region];
          if (!regionLogic) continue;

          // Update maxKeysUsed only for regions exclusively behind the deferred door
          const isExclusivelyBehindDeferredDoor = doorPassed && regionsReachableWithoutDeferredDoor !== null && !regionsReachableWithoutDeferredDoor.has(region);
          if (isExclusivelyBehindDeferredDoor && !regionsSetThisIteration.has(region)) {
            regionsSetThisIteration.add(region);
            if (keysUsed > (ctx.regionMaxKeysUsed.get(region) ?? -1)) {
              ctx.regionMaxKeysUsed.set(region, keysUsed);
            }
          }

          if (regionLogic.exits) {
            for (const { name: nextExitName, exit, meta } of this.getRegionExits(region)) {
              if (!exit.to) continue;
              if (meta.isOverworld) continue;
              const countsAsKeyDoor = meta.isSKDoor && !meta.isPairedWithBK;

              let canReachKeyCost = 0;

              const status = evaluator.evaluateWorldLogic(exit.requirements, {
                regionName: region,
                dungeonId: this.dungeonId,
                crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
                linkState: regionState?.linkState ?? "link",
                assumeSmallKey: meta.isSKDoor,
                assumeBigKey: this.effectivelyHasBigKey,
                canReachRegion: (targetRegion: string) => {
                  if (this.regions[targetRegion]?.type === "Dungeon") {
                    const targetMinKeys = ctx.regionMinKeysUsed.get(targetRegion);
                    if (targetMinKeys !== undefined) {
                      // Verify reachable without deferred door to prevent
                      // canReach from bypassing it via Dijkstra shortcuts
                      if (reachableWithoutDeferred.has(targetRegion)) {
                        canReachKeyCost = Math.max(canReachKeyCost, targetMinKeys);
                        return "available";
                      }
                    }
                    // Fall back to visited set for regions discovered after
                    // the deferred door opens
                    if (visited.has(`${targetRegion}|orange`) || visited.has(`${targetRegion}|blue`)) {
                      const visitedMinKeys = ctx.regionMinKeysUsed.get(targetRegion);
                      if (visitedMinKeys !== undefined) {
                        canReachKeyCost = Math.max(canReachKeyCost, visitedMinKeys);
                      }
                      return "available";
                    }
                    return "unavailable";
                  }
                  return "available";
                },
              });

              if (status !== "unavailable") {
                // Calculate effective key cost including canReach requirements
                const baseNextKeys = keysUsed + (countsAsKeyDoor ? 1 : 0);
                const effectiveKeyCost = Math.max(baseNextKeys, canReachKeyCost);

                const priority = countsAsKeyDoor ? effectiveKeyCost + 100 : effectiveKeyCost;
                exitQueue.enqueue({ from: region, exitName: nextExitName, to: exit.to, crystalState, priority, isKeyDoor: countsAsKeyDoor });
              }
            }
          }

          if (this.hasCrystalSwitch(region)) {
            if (
              this.canHitCrystalSwitch(region, {
                regionName: region,
                dungeonId: this.dungeonId,
                crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
                linkState: regionState?.linkState ?? "link",
              })
            ) {
              exitQueue.enqueue({ from: region, exitName: "crystal_switch", to: region, crystalState: this.toggleCrystalState(crystalState), priority: keysUsed, isKeyDoor: false });
            }
          }
        }

        if (exitQueue.isEmpty() && !deferred && deferredExit) {
          deferred = true;
          doorPassed = true;

          // Save regions reachable before the deferred door was opened
          regionsReachableWithoutDeferredDoor = new Set(Array.from(visited).map((visitKey) => visitKey.split("|")[0]));

          // Clear visited for target so we can re-process it
          visited.delete(`${deferredExit.to}|blue`);
          visited.delete(`${deferredExit.to}|orange`);

          exitQueue.enqueue(deferredExit);
        }
      }
    }

    // maxKeysUsed = 0 for regions reachable before any door (with all items).
    // When player lacks items, minKeysUsed may be higher, signaling contention.
    for (const region of regionsReachableBeforeAnyDoor) {
      if (ctx.regionMinKeysUsed.has(region) && !ctx.regionMaxKeysUsed.has(region)) {
        ctx.regionMaxKeysUsed.set(region, 0);
      }
    }
  }

  private finalBFS(ctx: DungeonContext, entryRegions: Map<string, { linkState: LinkState }>, entryStatus: Map<string, LogicStatus>, inventoryKeys: number, keyCountingEvaluator: RequirementEvaluator, entryOolReasons?: Map<string, string[]>) {
    // Phase 1: Discover all traversable regions (ignoring key counts).
    // Phase 2: Fixed-point key counting. Phase 3: Compute final status.
    // Partial mode uses keyCountingEvaluator (all items) for discovery.

    const actuallyHasBigKey = this.actuallyHasBigKey;
    const effectiveMinKeysMap = actuallyHasBigKey ? ctx.regionMinKeysUsed : ctx.regionMinKeysUsedNoBK;
    // Contention map: in partial mode, this is computed with all-items + all
    // dungeon entrance regions assumed reachable. Used for door-counting and
    // worst-case contention analysis so the player COULD-have-it case is
    // reflected even when current inventory/entrances don't reach some doors.
    const effectiveMinKeysMapContention = actuallyHasBigKey ? ctx.regionMinKeysUsedContention : ctx.regionMinKeysUsedNoBKContention;

    // Pre-compute total keys from Dijkstra data (for canReach contention checks).
    let prelimTotalKeys = inventoryKeys;
    {
      const prelimDiscovered = new Set<string>();
      let changed = true;
      while (changed) {
        changed = false;
        for (const [regionName, minKeys] of effectiveMinKeysMap) {
          if (minKeys > prelimTotalKeys) continue;
          for (const keyLoc of this.smallKeysInRegion(regionName)) {
            if (prelimDiscovered.has(keyLoc)) continue;
            prelimDiscovered.add(keyLoc);
            prelimTotalKeys++;
            changed = true;
          }
        }
      }
    }

    // === PHASE 1: Discovery ===
    const visited = new Set<string>();
    const queue: Array<{ region: string; crystalState: CrystalSwitchState; fromEntryStatus: LogicStatus }> = [];

    // Best entry status per "region|crystalState" (prevents cross-crystal-state borrowing).
    const regionEntryStatus = new Map<string, LogicStatus>();

    // A region's link state belongs to the path that gives it its best status. Without this, a link
    // state from one path (e.g. an unusable entrance seeded as Link) would be paired with the status
    // of another (a bunny walking in from a usable entrance), letting the bunny act as Link.
    // Returns true when the region's link state changed (its exits must then be re-evaluated).
    const regionLinkStatus = new Map<string, LogicStatus>();
    const recordLinkState = (region: string, status: LogicStatus, linkState: LinkState): boolean => {
      const state = ctx.reachable.get(region);
      if (!state) return false;
      const previous = regionLinkStatus.get(region);
      let next = state.linkState;
      if (previous === undefined || isBetterStatus(status, previous)) {
        regionLinkStatus.set(region, status);
        next = linkState;
      } else if (status === previous) {
        next = combineLinkStates(state.linkState, linkState);
      }
      if (next === state.linkState) return false;
      state.linkState = next;
      return true;
    };

    // canReach|<room of this dungeon>: a room counts only once this search has reached it. Rooms whose
    // exits asked about one that wasn't reached (yet) wait for it, and are processed again when its best
    // status improves. Without this, a rule that needs a room only reachable through itself (Ice Crystal
    // Left Blue Barrier needs Ice Refill) would open itself.
    const bestReachedStatus = new Map<string, LogicStatus>();
    const canReachWaiters = new Map<string, Map<string, { region: string; crystalState: CrystalSwitchState }>>();
    const wakeCanReachWaiters = (target: string, status: LogicStatus) => {
      const best = bestReachedStatus.get(target);
      if (best !== undefined && !isBetterStatus(status, best)) return;
      bestReachedStatus.set(target, status);
      for (const { region: waiter, crystalState: waiterState } of canReachWaiters.get(target)?.values() ?? []) {
        for (const st of ["available", "ool", "possible", "unavailable"] as LogicStatus[]) {
          for (const ls of ["link", "superbunny", "bunny"] as LinkState[]) visited.delete(`${waiter}|${waiterState}|${st}|${ls}`);
        }
        queue.push({ region: waiter, crystalState: waiterState, fromEntryStatus: regionEntryStatus.get(`${waiter}|${waiterState}`) ?? "unavailable" });
      }
    };

    // Track whether entry regions have been upgraded to Link via die-to-revive.
    // When any deep room triggers die-to-revive, we re-queue entry regions as Link
    // (player respawns at entry and can re-traverse as Link).
    let entryUpgradedToLink = false;

    for (const [regionName, { linkState }] of entryRegions) {
      const thisEntryStatus = entryStatus.get(regionName) ?? "available";
      queue.push({ region: regionName, crystalState: "orange", fromEntryStatus: thisEntryStatus });
      // Apply die-to-revive for entry regions.
      const { linkState: effectiveLinkState } = this.getDieReviveState(regionName, linkState);
      if (!regionLinkStatus.has(regionName)) {
        ctx.reachable.set(regionName, {
          status: "available", // Placeholder, will be updated in Phase 3
          linkState: effectiveLinkState,
          crystalStates: new Set(["orange"]),
        });
      }
      recordLinkState(regionName, thisEntryStatus, effectiveLinkState);
      // Seed entry ool reasons from portal (e.g. dark room navigation to reach dungeon)
      const portalReasons = entryOolReasons?.get(regionName);
      if ((thisEntryStatus === "ool" || thisEntryStatus === "possible") && portalReasons?.length) {
        this.addEntryOolReasons(ctx, regionName, portalReasons);
      }
      // Use the best status if this region is also another entry portal
      const entryKey = `${regionName}|orange`;
      const currentStatus = regionEntryStatus.get(entryKey);
      if (!currentStatus || isBetterStatus(thisEntryStatus, currentStatus)) {
        regionEntryStatus.set(entryKey, thisEntryStatus);
      }
    }

    while (queue.length > 0) {
      const { region, crystalState, fromEntryStatus: queuedEntryStatus } = queue.shift()!;

      // Use current entry status (not stale queued value) for correct propagation.
      const currentRegionEntryStatus = regionEntryStatus.get(`${region}|${crystalState}`) ?? queuedEntryStatus;

      const regionState = ctx.reachable.get(region);
      // Link state is part of the visit key: a region re-reached with a different link state must be
      // re-processed, since its exits evaluate differently for Link and a bunny.
      const visitKey = `${region}|${crystalState}|${currentRegionEntryStatus}|${regionState?.linkState}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      const regionLogic = this.regions[region];
      if (!regionLogic) continue;

      // Die-to-revive: superbunny in a revivable room can die and become Link.
      // Upgrade the room's linkState in-place so location evaluation sees "link".
      const baseRegionLinkState = regionState?.linkState ?? "link";
      const { linkState: effectiveLinkState, reviveCap } = this.getDieReviveState(region, baseRegionLinkState);
      if (effectiveLinkState !== baseRegionLinkState && regionState) {
        regionState.linkState = effectiveLinkState;
        // When a deep room triggers die-to-revive, the player dies and respawns at the
        // dungeon entrance as Link. Re-queue all entry regions as Link so previously-visited
        // rooms can be re-traversed with full Link capabilities.
        if (!entryUpgradedToLink) {
          entryUpgradedToLink = true;
          for (const [entryName, { linkState: entryLinkState }] of entryRegions) {
            const { linkState: entryEffective, reviveCap: entryCap } = this.getDieReviveState(entryName, entryLinkState);
            // If this entry region wasn't already upgraded, upgrade it now.
            const entryState = ctx.reachable.get(entryName);
            if (entryState && entryState.linkState !== "link") {
              entryState.linkState = "link";
            }
            const entryReviveCap = entryEffective === "link" ? entryCap : reviveCap;
            const entryStatus2 = minimumStatus(entryStatus.get(entryName) ?? "available", entryReviveCap);
            // Clear visited so re-processing happens with the link state.
            for (const crystalState2 of (ctx.reachable.get(entryName)?.crystalStates ?? ["orange"])) {
              for (const st of ["available", "ool", "possible", "unavailable"] as LogicStatus[]) {
                for (const ls of ["link", "superbunny", "bunny"] as LinkState[]) {
                  visited.delete(`${entryName}|${crystalState2}|${st}|${ls}`);
                }
              }
            }
            queue.push({ region: entryName, crystalState: "orange", fromEntryStatus: entryStatus2 });
          }
        }
      }
      // Cap the current entry status by the revive penalty (ool for noglitches).
      const cappedRegionEntryStatus = minimumStatus(currentRegionEntryStatus, reviveCap);
      if (cappedRegionEntryStatus !== "unavailable") wakeCanReachWaiters(region, cappedRegionEntryStatus);
      // Track revive cap per region so Phase 3 can attribute "canDungeonBunnyRevive"
      if (reviveCap === "ool") {
        ctx.regionReviveCap.set(region, "ool");
      }

      if (regionLogic.exits) {
        for (const { exit, meta } of this.getRegionExits(region)) {
          if (!exit.to) continue;
          if (meta.isOverworld) continue;
          // A bunny cannot lift the pots or push the blocks in the way. The extracted graph only has
          // these as Moon Pearl rules where OWR's vanilla layout makes the room a bunny region, so with
          // entrance shuffle (a dungeon entered from the other world) they are enforced here.
          if (meta.isBunnyImpassable && effectiveLinkState === "bunny") continue;

          // Discovery: evaluate with keyCountingEvaluator + assumeBigKey.
          // Track canReach targets to detect alternate-path divergence with actual evaluator.
          const keyCountingCanReachTargets = new Set<string>();
          const requirementStatus = keyCountingEvaluator.evaluateWorldLogic(exit.requirements, {
            regionName: region,
            dungeonId: this.dungeonId,
            crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
            linkState: effectiveLinkState,
            assumeSmallKey: meta.isSKDoor,
            assumeBigKey: this.effectivelyHasBigKey,
            canReachRegion: (targetRegion: string) => {
              if (this.regions[targetRegion]?.type === "Dungeon") {
                keyCountingCanReachTargets.add(targetRegion);
                return "available";
              }
              return this.canReachOverworldRegion?.(targetRegion) ?? "available";
            },
          });

          if (requirementStatus === "unavailable") continue;

          // Evaluate actual traversability (real inventory, not assumptions).
          const exitReasons = new Set<string>();
          const actualStatus = this.requirementEvaluator.evaluateWorldLogic(exit.requirements, {
            regionName: region,
            dungeonId: this.dungeonId,
            crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
            linkState: effectiveLinkState,
            assumeSmallKey: meta.isSKDoor,
            assumeBigKey: this.actuallyHasBigKey,
            reasons: exitReasons,
            canReachRegion: (targetRegion: string) => {
              if (this.regions[targetRegion]?.type === "Dungeon") {
                const reached = bestReachedStatus.get(targetRegion) ?? "unavailable";
                if (reached === "unavailable") {
                  if (!canReachWaiters.has(targetRegion)) canReachWaiters.set(targetRegion, new Map());
                  canReachWaiters.get(targetRegion)!.set(`${region}|${crystalState}`, { region, crystalState });
                  return "unavailable";
                }
                // canReach target not needed by key-counting evaluator (e.g., somaria
                // shortcut) — flag as "possible" if it costs extra key doors.
                if (!keyCountingCanReachTargets.has(targetRegion)) {
                  const targetMinKeys = ctx.regionMinKeysUsed.get(targetRegion);
                  const currentMinKeys = ctx.regionMinKeysUsed.get(region);
                  if (targetMinKeys !== undefined && currentMinKeys !== undefined && targetMinKeys > currentMinKeys) {
                    return minimumStatus(reached, "possible");
                  }
                }
                // Target has key contention (maxKeys > minKeys) and player lacks keys
                // for worst case — degrade to "possible".
                const targetMaxKeys = ctx.regionMaxKeysUsed.get(targetRegion);
                const targetMinKeys2 = effectiveMinKeysMap.get(targetRegion);
                if (targetMaxKeys !== undefined && targetMinKeys2 !== undefined && targetMaxKeys > targetMinKeys2) {
                  if (prelimTotalKeys < targetMaxKeys) {
                    return minimumStatus(reached, "possible");
                  }
                }
                return reached;
              }
              return this.canReachOverworldRegion?.(targetRegion) ?? "available";
            },
          });

          // Effective entry status = min(region's entry status, actual traversability)
          const effectiveEntryStatus = minimumStatus(cappedRegionEntryStatus, actualStatus);

          // Propagate exit ool reasons to destination region
          if (exitReasons.size > 0) {
            this.addEntryOolReasons(ctx, exit.to, exitReasons);
          }
          // If this region's revive cap caused ool for exit traversal, propagate it too
          if (reviveCap === "ool" && cappedRegionEntryStatus === "ool") {
            this.addEntryOolReasons(ctx, exit.to, ["canDungeonBunnyRevive"]);
          }
          // If entry status (from portal) is ool/possible, propagate those reasons to children too
          if (cappedRegionEntryStatus === "ool" || cappedRegionEntryStatus === "possible") {
            const regionEntryReasons = ctx.regionEntryOolReasons.get(region);
            if (regionEntryReasons?.size) {
              this.addEntryOolReasons(ctx, exit.to, regionEntryReasons);
            }
          }

          // Add to reachable if not already there
          if (!ctx.reachable.has(exit.to)) {
            const linkState = effectiveLinkState;
            ctx.reachable.set(exit.to, {
              status: "available", // Placeholder
              linkState,
              crystalStates: new Set([crystalState]),
            });
            regionLinkStatus.set(exit.to, effectiveEntryStatus);
            regionEntryStatus.set(`${exit.to}|${crystalState}`, effectiveEntryStatus);
            queue.push({ region: exit.to, crystalState, fromEntryStatus: effectiveEntryStatus });
          } else {
            // A better (or equally good) path can change who the player is in this region
            if (recordLinkState(exit.to, effectiveEntryStatus, effectiveLinkState)) {
              for (const reachedCrystalState of ctx.reachable.get(exit.to)!.crystalStates) {
                const reachedStatus = regionEntryStatus.get(`${exit.to}|${reachedCrystalState}`) ?? effectiveEntryStatus;
                queue.push({ region: exit.to, crystalState: reachedCrystalState, fromEntryStatus: reachedStatus });
              }
            }
            // Update crystal states if we've reached from a different crystal state
            const existing = ctx.reachable.get(exit.to)!;
            if (!existing.crystalStates.has(crystalState)) {
              existing.crystalStates.add(crystalState);
              // Set entry status for this new crystal state path, but never
              // downgrade a better value already recorded (e.g. by a crystal
              // switch toggle) — the upgrade check below handles improvements.
              const existingEntry = regionEntryStatus.get(`${exit.to}|${crystalState}`);
              if (!existingEntry || isBetterStatus(effectiveEntryStatus, existingEntry)) {
                regionEntryStatus.set(`${exit.to}|${crystalState}`, effectiveEntryStatus);
              }
              queue.push({ region: exit.to, crystalState, fromEntryStatus: effectiveEntryStatus });
            }
          }

          // Update entry status if we found a better path for this crystal state
          const exitEntryKey = `${exit.to}|${crystalState}`;
          const currentEntryStatus = regionEntryStatus.get(exitEntryKey);
          if (currentEntryStatus && isBetterStatus(effectiveEntryStatus, currentEntryStatus)) {
            regionEntryStatus.set(exitEntryKey, effectiveEntryStatus);
            // Re-add to queue so the upgrade propagates to children
            queue.push({ region: exit.to, crystalState, fromEntryStatus: effectiveEntryStatus });
          }
        }
      }

      // Handle crystal switches
      if (this.hasCrystalSwitch(region)) {
        if (
          this.canHitCrystalSwitch(region, {
            regionName: region,
            dungeonId: this.dungeonId,
            crystalStates: SINGLE_CRYSTAL_STATE[crystalState],
            linkState: effectiveLinkState,
          })
        ) {
          const newCrystalState = this.toggleCrystalState(crystalState);
          // The toggled crystal state is reached with THIS region's entry status.
          // Record it (upgrading if better) so a worse-status path that already
          // reached the region in the toggled state — e.g. an unavailable gap
          // crossing from another entrance — can't suppress this better path.
          const toggleKey = `${region}|${newCrystalState}`;
          const currentToggleStatus = regionEntryStatus.get(toggleKey);
          if (!currentToggleStatus || isBetterStatus(cappedRegionEntryStatus, currentToggleStatus)) {
            regionEntryStatus.set(toggleKey, cappedRegionEntryStatus);
            queue.push({ region, crystalState: newCrystalState, fromEntryStatus: cappedRegionEntryStatus });
          }
        }
      }
    }

    // === PHASE 2: Fixed-point key counting ===
    // Track keys by minKeysUsed threshold to determine which keys are available
    // before reaching a particular region.
    const keysByThreshold = new Map<number, Set<string>>();

    ctx.totalKeysAvailable = inventoryKeys;
    let keysChanged = true;

    while (keysChanged) {
      keysChanged = false;
      for (const [regionName] of ctx.reachable) {
        if (!effectiveMinKeysMap.has(regionName)) continue;
        const minKeysUsed = effectiveMinKeysMap.get(regionName)!;
        if (ctx.totalKeysAvailable < minKeysUsed) continue;

        for (const keyLoc of this.smallKeysInRegion(regionName)) {
          if (!ctx.discoveredKeyLocations.has(keyLoc)) {
            ctx.discoveredKeyLocations.add(keyLoc);
            ctx.totalKeysAvailable++;
            keysChanged = true;

            if (!keysByThreshold.has(minKeysUsed)) {
              keysByThreshold.set(minKeysUsed, new Set());
            }
            keysByThreshold.get(minKeysUsed)!.add(keyLoc);
          }
        }
      }
    }

    // === PHASE 3: Compute final status for each region ===
    const isWildKeys = this.state.settings.wildSmallKeys === "wild";

    const keyToRegion = new Map<string, string>();
    for (const [regionName] of ctx.reachable) {
      for (const keyLoc of this.smallKeysInRegion(regionName)) {
        keyToRegion.set(keyLoc, regionName);
      }
    }

    // Caches for expensive BFS queries, reused across all (region, key) pairs.
    const gatedByCache = new Map<string, boolean>();
    const backtrackCache = new Map<string, boolean>();
    const differentBranchCache = new Map<string, boolean>();

    // Pottery mode: only applies if this dungeon has shuffled pot/keydrop keys.
    const isPotteryKeyMode = this.shuffledKeysInDungeon(ctx) > 0;
    // Count unique door pairs whose source region is reachable under the effective
    // map (excludes doors that are only reachable past the BK door when the player
    // lacks the big key). This prevents inflated contention from inaccessible doors.
    let estimatedUniqueDoors = 0;
    {
      const seenDoorPairs = new Set<string>();
      for (const doorName of ctx.pendingKeyDoors) {
        const sourceRegion = this.findDoorSourceRegion(doorName);
        if (!sourceRegion) continue;
        if (effectiveMinKeysMapContention.get(sourceRegion) === undefined) continue;
        const exitData = this.regions[sourceRegion]?.exits?.[doorName];
        const destRegion = exitData?.to;
        const pairKey = destRegion ? this.getDoorPairKey(sourceRegion, destRegion) : doorName;
        if (seenDoorPairs.has(pairKey)) continue;
        seenDoorPairs.add(pairKey);
        estimatedUniqueDoors++;
      }
    }

    // Count threshold-0 doors (front-side branching choices).
    // In partial mode with entrance shuffle, also count extra branches that
    // contention exposes but the actual-inventory dijkstra didn't reach —
    // these represent doors a player could waste keys on via unlinked entrances.
    let doorsAtThreshold0 = 0;
    let extraContentionBranches = 0;
    const trackExtra = this.protection === "partial" && this.state.settings.entranceMode !== "none";
    {
      const seenContention = new Set<string>();
      const seenExtra = new Set<string>();
      for (const doorName of ctx.pendingKeyDoors) {
        const sourceRegion = this.findDoorSourceRegion(doorName);
        if (!sourceRegion) continue;
        const contentionMin = effectiveMinKeysMapContention.get(sourceRegion);
        const reverseDoor = this.findReverseDoor(doorName, ctx.pendingKeyDoors);
        // A door only creates entrance-shuffle contention if its source is
        // reachable with the player's ACTUAL items via some entrance. Item-gated
        // wings (e.g. requiring hammer) can't absorb keys even if their entrance
        // were placed, so they must not inflate worst-case contention.
        const itemReachableViaAnyEntrance = ctx.regionMinKeysUsedContentionActual.has(sourceRegion);
        if (contentionMin === 0) {
          // Front-side branching doors reachable without spending a key (assuming all entrances).
          if (!(reverseDoor && seenContention.has(reverseDoor))) {
            seenContention.add(doorName);
            doorsAtThreshold0++;
          }
          if (trackExtra && itemReachableViaAnyEntrance && effectiveMinKeysMap.get(sourceRegion) !== 0) {
            if (!(reverseDoor && seenExtra.has(reverseDoor))) {
              seenExtra.add(doorName);
              extraContentionBranches++;
            }
          }
        } else if (
          trackExtra &&
          itemReachableViaAnyEntrance &&
          contentionMin !== undefined &&
          effectiveMinKeysMap.get(sourceRegion) === undefined &&
          !ctx.regionMinKeysUsed.has(sourceRegion)
        ) {
          // Doors in a wing reachable ONLY via an entrance that isn't placed on
          // the tracker yet. Key logic assumes the player could find that
          // entrance and waste keys back there, so these count toward worst-case
          // contention even at deeper key thresholds. A wing the placed entrances
          // reach once the big key is found (e.g. Ice Palace past its big key door)
          // is only big-key gated: it is not a missing entrance, and can't absorb
          // keys before the big key is in hand.
          if (!(reverseDoor && seenExtra.has(reverseDoor))) {
            seenExtra.add(doorName);
            extraContentionBranches++;
          }
        }
      }
    }

    // Offset extra entrance-shuffle contention by the keys those same unplaced
    // wings provide. The worst-case model assumes the player could reach an
    // unplaced entrance to waste keys on its wing's doors — but reaching that
    // wing also yields any in-place keys located there. When a wing supplies as
    // many keys as it has doors, exploring it is key-neutral and cannot cause a
    // softlock, so it shouldn't count as contention. Keys shuffled out of the
    // wing (e.g. pottery/keydrop shuffle) are not counted, preserving contention
    // in those modes.
    if (trackExtra && extraContentionBranches > 0) {
      let extraContentionKeys = 0;
      for (const regionName of effectiveMinKeysMapContention.keys()) {
        if (effectiveMinKeysMap.has(regionName)) continue;
        extraContentionKeys += this.smallKeysInRegion(regionName).length;
      }
      extraContentionBranches = Math.max(0, extraContentionBranches - extraContentionKeys);
    }

    // Precompute unique door pairs and per-region protected door counts for
    // pottery-mode contention (avoids running a BFS per region inside the loop).
    const potteryProtectedDoors = new Map<string, number>();
    if (isPotteryKeyMode && doorsAtThreshold0 > 1 && ctx.totalKeysAvailable < estimatedUniqueDoors - 1) {
      // Build unique door pairs: [sourceRegion, destRegion]
      const uniqueDoorPairs: [string, string][] = [];
      const seenPairs = new Set<string>();
      for (const doorName of ctx.pendingKeyDoors) {
        const doorSource = this.findDoorSourceRegion(doorName);
        if (!doorSource) continue;
        const exitData = this.regions[doorSource]?.exits?.[doorName];
        if (!exitData?.to) continue;
        const pairKey = this.getDoorPairKey(doorSource, exitData.to);
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        uniqueDoorPairs.push([doorSource, exitData.to]);
      }

      // BFS from entries to get baseline full-reachability set.
      // Only regions whose removal disconnects a door region can have
      // protectedDoors > 0.  For all others we skip the per-region BFS.
      const fullReachable = new Set<string>();
      {
        const q: string[] = [];
        for (const [entryName, entryMinKeys] of effectiveMinKeysMapContention) {
          if (entryMinKeys === 0) { q.push(entryName); fullReachable.add(entryName); }
        }
        while (q.length > 0) {
          const cur = q.shift()!;
          const curLogic = this.regions[cur];
          if (!curLogic?.exits) continue;
          for (const exit of Object.values(curLogic.exits)) {
            if (!exit.to || fullReachable.has(exit.to) || !ctx.reachable.has(exit.to)) continue;
            fullReachable.add(exit.to);
            q.push(exit.to);
          }
        }
      }

      for (const [regionName] of ctx.reachable) {
        if (!fullReachable.has(regionName)) {
          // Region isn't even reachable from entries at threshold 0 — can't gate doors
          potteryProtectedDoors.set(regionName, 0);
          continue;
        }
        // BFS from entries excluding this region
        const reachableWithout = new Set<string>();
        const bfsQueue: string[] = [];
        for (const [entryName, entryMinKeys] of effectiveMinKeysMapContention) {
          if (entryMinKeys === 0 && entryName !== regionName) {
            bfsQueue.push(entryName);
            reachableWithout.add(entryName);
          }
        }
        while (bfsQueue.length > 0) {
          const current = bfsQueue.shift()!;
          const currentLogic = this.regions[current];
          if (!currentLogic?.exits) continue;
          for (const exit of Object.values(currentLogic.exits)) {
            if (!exit.to || exit.to === regionName || reachableWithout.has(exit.to) || !ctx.reachable.has(exit.to)) continue;
            reachableWithout.add(exit.to);
            bfsQueue.push(exit.to);
          }
        }
        // If nothing changed, this region isn't an articulation point
        if (reachableWithout.size === fullReachable.size - 1) {
          potteryProtectedDoors.set(regionName, 0);
          continue;
        }
        let protectedCount = 0;
        for (const [src, dst] of uniqueDoorPairs) {
          if (!reachableWithout.has(src) && !reachableWithout.has(dst)) {
            protectedCount++;
          }
        }
        potteryProtectedDoors.set(regionName, protectedCount);
      }
    }

    for (const [regionName, regionState] of ctx.reachable) {
      // Calculate key-based status
      let keyStatus: LogicStatus = "available";

      // Only apply key-based status logic when wild small keys is enabled
      if (isWildKeys) {
        // If Dijkstra couldn't reach this region (using effective map), mark as unavailable
        if (!effectiveMinKeysMap.has(regionName)) {
          keyStatus = "unavailable";
        } else {
          const minKeysUsed = effectiveMinKeysMap.get(regionName)!;
          const maxKeysUsed = ctx.regionMaxKeysUsed.get(regionName);

          // Count keys collectible BEFORE reaching this region
          let keysAvailableBeforeRegion = inventoryKeys;
          // effectiveMaxKeys >= minKeysUsed (no-BK path may require more keys).
          // When the player lacks the big key (and we're not in pottery-key mode
          // where contention can come from shuffled pot/drop keys), cap by the
          // count of SK doors reachable without BK — the player can never spend
          // more keys than there are doors they can actually reach.
          const rawMaxKeys = Math.max(maxKeysUsed ?? minKeysUsed, minKeysUsed);
          const effectiveMaxKeys = !this.actuallyHasBigKey && !isPotteryKeyMode
            ? Math.max(minKeysUsed, Math.min(rawMaxKeys, estimatedUniqueDoors))
            : rawMaxKeys;

          for (const [, keys] of keysByThreshold) {
            if (keysAvailableBeforeRegion >= effectiveMaxKeys) break; // Already have enough keys
            for (const keyLoc of keys) {
              const keyRegion = keyToRegion.get(keyLoc);
              if (keyRegion) {
                const keyMinKeys = effectiveMinKeysMap.get(keyRegion) ?? 0;

                // Downstream: need >= maxKeysUsed to reach key, or only reachable
                // through the target region itself. A key gated by the target can
                // never help open the way TO the target — even if the player could
                // backtrack with it afterwards, obtaining it requires the target
                // to already be reached (e.g. HC boomerang guard's drop must not
                // make the boomerang door "affordable").
                const isDownstreamByThreshold = keyMinKeys >= effectiveMaxKeys;
                let isGatedByTarget = false;
                if (!isDownstreamByThreshold) {
                  const gateKey = `${keyRegion}|${regionName}`;
                  if (!gatedByCache.has(gateKey)) {
                    gatedByCache.set(gateKey, this.isRegionGatedBy(keyRegion, regionName, ctx));
                  }
                  isGatedByTarget = gatedByCache.get(gateKey)!;
                }
                const isDownstream = isDownstreamByThreshold || isGatedByTarget;

                // Different branch: same threshold but requires different door commitment
                let isOnDifferentBranch = false;
                if (!isDownstream) {
                  const branchKey = `${keyRegion}|${regionName}`;
                  if (!differentBranchCache.has(branchKey)) {
                    differentBranchCache.set(branchKey, this.isKeyOnDifferentBranch(keyRegion, regionName, ctx, gatedByCache, backtrackCache));
                  }
                  isOnDifferentBranch = differentBranchCache.get(branchKey)!;
                }

                if (!isDownstream && !isOnDifferentBranch) {
                  keysAvailableBeforeRegion++;
                }
              }
            }
          }

          if (ctx.totalKeysAvailable < minKeysUsed) {
            keyStatus = "unavailable";
          } else if (effectiveMaxKeys > 0) {
            if (keysAvailableBeforeRegion >= effectiveMaxKeys) {
              // Pottery-mode contention: branching dungeon with shuffled pot/drop keys
              if (isPotteryKeyMode && doorsAtThreshold0 > 1 && ctx.totalKeysAvailable < estimatedUniqueDoors - 1) {
                const protectedDoors = potteryProtectedDoors.get(regionName) ?? 0;
                const wasteable = Math.max(0, estimatedUniqueDoors - minKeysUsed - protectedDoors);
                if (ctx.totalKeysAvailable >= minKeysUsed + wasteable) {
                  keyStatus = "available";
                } else {
                  keyStatus = "possible";
                }
              } else if (
                doorsAtThreshold0 > 1 &&
                ctx.totalKeysAvailable < estimatedUniqueDoors &&
                minKeysUsed > (maxKeysUsed ?? minKeysUsed)
              ) {
                // Constrained-path contention: missing items force a more expensive
                // path (minKeys > maxKeys), with branching choices and limited keys.
                keyStatus = "possible";
              } else if (
                this.protection === "partial" &&
                extraContentionBranches > 0 &&
                minKeysUsed + extraContentionBranches > ctx.totalKeysAvailable
              ) {
                // Entrance-shuffle contention: extra branching exposed by
                // unlinked entrances could absorb keys needed on this path.
                keyStatus = "possible";
              } else {
                keyStatus = "available";
              }
            } else {
              keyStatus = "possible";
            }
          }
        }
      }

      // Get the best entry status across all crystal states for this region
      const orangeEntry = regionEntryStatus.get(`${regionName}|orange`);
      const blueEntry = regionEntryStatus.get(`${regionName}|blue`);
      const entryRegionStatus: LogicStatus = orangeEntry && blueEntry
        ? (isBetterStatus(orangeEntry, blueEntry) ? orangeEntry : blueEntry)
        : orangeEntry ?? blueEntry ?? "available";

      // Final status is the combination of entry status and key status
      regionState.status = minimumStatus(entryRegionStatus, keyStatus);

      // Populate reasons for this region (sequence breaks for ool, static key assumptions for possible)
      if (regionState.status === "ool" || regionState.status === "possible") {
        const reasons = new Set<string>();
        // Reasons from entry traversal (exit requirements that returned ool, e.g. hover)
        const entryReasons = ctx.regionEntryOolReasons.get(regionName);
        if (entryReasons) for (const r of entryReasons) reasons.add(r);
        // If die-to-revive cap caused ool for this region itself
        if (ctx.regionReviveCap.get(regionName) === "ool") {
          reasons.add("canDungeonBunnyRevive");
        }
        if (reasons.size > 0) regionState.oolReasons = Array.from(reasons);
      } else {
        regionState.oolReasons = undefined;
      }
    }
  }

  /** Add ool-reason keys to a region's accumulated entry-reasons set, creating it on first use. */
  private addEntryOolReasons(ctx: DungeonContext, region: string, reasons: Iterable<string>): void {
    let set = ctx.regionEntryOolReasons.get(region);
    if (!set) {
      set = new Set<string>();
      ctx.regionEntryOolReasons.set(region, set);
    }
    for (const r of reasons) set.add(r);
  }

  /** Shallow-copy all entries from one min-keys map into another. */
  private static copyMap(src: Map<string, number>, dst: Map<string, number>): void {
    for (const [region, keys] of src) dst.set(region, keys);
  }

  private initializeDungeonContext(entryRegions: Map<string, { linkState: LinkState }>, inventoryKeys: number, entryKeyCost: Map<string, number> = new Map()): DungeonContext {
    const ctx: DungeonContext = {
      reachable: new Map<string, DungeonRegionState>(),
      pendingKeyDoors: [],
      pendingKeyDoorSet: new Set<string>(),
      regionMaxKeysUsed: new Map<string, number>(),
      regionMinKeysUsed: new Map<string, number>(),
      regionMinKeysUsedNoBK: new Map<string, number>(),
      regionMinKeysUsedContention: new Map<string, number>(),
      regionMinKeysUsedNoBKContention: new Map<string, number>(),
      regionMinKeysUsedContentionActual: new Map<string, number>(),
      discoveredKeyLocations: new Set<string>(),
      totalKeysAvailable: inventoryKeys,
      regionReviveCap: new Map<string, LogicStatus>(),
      regionEntryOolReasons: new Map<string, Set<string>>(),
    };

    const initialCrystalState: CrystalSwitchState = "orange";
    for (const [regionName, { linkState }] of entryRegions) {
      // Apply die-to-revive for entry regions: superbunny can die and become Link.
      const { linkState: effectiveLinkState } = this.getDieReviveState(regionName, linkState);
      const initialState: DungeonRegionState = {
        status: "available",
        linkState: effectiveLinkState,
        crystalStates: new Set([initialCrystalState]),
      };
      ctx.reachable.set(regionName, initialState);
      // Set the initial minKeysUsed to the key cost of reaching this portal
      // Portals reached via dungeon exits have a key cost > 0
      const keyCost = entryKeyCost.get(regionName) ?? 0;
      ctx.regionMinKeysUsed.set(regionName, keyCost);
      ctx.regionMaxKeysUsed.set(regionName, keyCost);
    }
    return ctx;
  }

  /**
   * Check if keyRegion is only reachable by going through gateRegion.
   * Uses BFS from entry regions (minKeysUsed=0), excluding gateRegion.
   */
  private isRegionGatedBy(keyRegion: string, gateRegion: string, ctx: DungeonContext): boolean {
    // If they're the same region, it's trivially gated
    if (keyRegion === gateRegion) return true;

    // BFS from all entry regions (regions with minKeysUsed=0), excluding gateRegion
    const visited = new Set<string>();
    const queue: string[] = [];

    // Start from all regions with minKeysUsed=0 (entry-level regions)
    for (const [regionName] of ctx.regionMinKeysUsed) {
      const minKeys = ctx.regionMinKeysUsed.get(regionName);
      if (minKeys === 0 && regionName !== gateRegion) {
        queue.push(regionName);
        visited.add(regionName);
      }
    }

    while (queue.length > 0) {
      const current = queue.shift()!;

      // Found keyRegion without going through gateRegion
      if (current === keyRegion) return false;

      const regionLogic = this.regions[current];
      if (!regionLogic?.exits) continue;

      for (const exit of Object.values(regionLogic.exits)) {
        if (!exit.to) continue;
        if (exit.to === gateRegion) continue; // Skip the gate region
        if (visited.has(exit.to)) continue;
        if (!ctx.reachable.has(exit.to)) continue; // Only consider reachable regions

        visited.add(exit.to);
        queue.push(exit.to);
      }
    }

    // Couldn't reach keyRegion without going through gateRegion
    return true;
  }

  /**
   * Check if key is on a branch that requires committing to a different door than the target.
   * For example, a key only reachable via a one-way warp that doesn't lead to the target.
   */
  private isKeyOnDifferentBranch(
    keyRegion: string,
    targetRegion: string,
    ctx: DungeonContext,
    gatedByCache: Map<string, boolean>,
    backtrackCache: Map<string, boolean>,
  ): boolean {
    if (keyRegion === targetRegion) return false;

    const targetMinKeys = ctx.regionMinKeysUsed.get(targetRegion) ?? 0;
    const keyMinKeys = ctx.regionMinKeysUsed.get(keyRegion) ?? 0;

    // If key is at threshold 0, it's always accessible
    if (keyMinKeys === 0) return false;

    // If target is at threshold 0, all keys are accessible (no key commitment yet)
    if (targetMinKeys === 0) return false;

    // Find gating regions at threshold >= 1 and same threshold as target.
    for (const [regionName] of ctx.regionMinKeysUsed) {
      const regionMinKeys = ctx.regionMinKeysUsed.get(regionName) ?? 0;
      if (regionMinKeys < 1) continue;
      if (regionMinKeys !== targetMinKeys) continue;
      if (regionName === targetRegion) continue;
      if (regionName === keyRegion) continue;

      // Check if keyRegion is gated by regionName
      const gateKeyForKey = `${keyRegion}|${regionName}`;
      if (!gatedByCache.has(gateKeyForKey)) {
        gatedByCache.set(gateKeyForKey, this.isRegionGatedBy(keyRegion, regionName, ctx));
      }
      if (gatedByCache.get(gateKeyForKey)!) {
        // Check if target is also gated by this region
        const gateKeyForTarget = `${targetRegion}|${regionName}`;
        if (!gatedByCache.has(gateKeyForTarget)) {
          gatedByCache.set(gateKeyForTarget, this.isRegionGatedBy(targetRegion, regionName, ctx));
        }
        if (!gatedByCache.get(gateKeyForTarget)!) {
          // Target NOT gated — check if key can backtrack to entry
          if (!backtrackCache.has(keyRegion)) {
            backtrackCache.set(keyRegion, this.canReachEntryFromRegion(keyRegion, ctx));
          }
          if (!backtrackCache.get(keyRegion)!) {
            return true;
          }
        }
      }
    }

    return false;
  }

  /**
   * Check if we can return from keyRegion to an entry region (threshold 0)
   * without using additional keys. Regions with no exits can save&quit, so return true.
   */
  private canReachEntryFromRegion(keyRegion: string, ctx: DungeonContext): boolean {
    const keyMinKeys = ctx.regionMinKeysUsed.get(keyRegion) ?? 0;

    // If keyRegion has no exits, consider it "can backtrack" (via save&quit)
    const keyRegionLogic = this.regions[keyRegion];
    if (!keyRegionLogic?.exits || Object.keys(keyRegionLogic.exits).length === 0) {
      return true;
    }

    // BFS from keyRegion, following exits that don't require additional keys
    const visited = new Set<string>();
    const queue: string[] = [keyRegion];
    visited.add(keyRegion);

    while (queue.length > 0) {
      const current = queue.shift()!;
      const currentMinKeys = ctx.regionMinKeysUsed.get(current) ?? 0;

      // If we reached a threshold 0 region, we can backtrack to entry
      if (currentMinKeys === 0) return true;

      const regionLogic = this.regions[current];
      if (!regionLogic?.exits) continue;

      for (const exit of Object.values(regionLogic.exits)) {
        if (!exit.to) continue;
        if (visited.has(exit.to)) continue;
        if (!ctx.reachable.has(exit.to)) continue;

        const exitMinKeys = ctx.regionMinKeysUsed.get(exit.to) ?? 0;

        // Only follow exits that don't require more keys than we already used
        // (i.e., going to regions at same or lower threshold)
        if (exitMinKeys <= keyMinKeys) {
          visited.add(exit.to);
          queue.push(exit.to);
        }
      }
    }

    // Couldn't reach an entry region without using more keys
    return false;
  }

  /**
   * Compute regions reachable from entry portals without opening any key door.
   * Uses a simple BFS with the all-items evaluator (same as bfsMaxKeys).
   * Regions reachable this way have maxKeysUsed = 0 (no key commitment needed).
   */
  private computeRegionsReachableWithoutKeys(
    entryRegions: Map<string, { linkState: LinkState }>,
    entryKeyCost: Map<string, number>,
    evaluator: RequirementEvaluator,
  ): Set<string> {
    const reachable = new Set<string>();
    const queue: string[] = [];

    // Start from all keyCost=0 entry portals
    for (const [regionName] of entryRegions) {
      const startKeyCost = entryKeyCost.get(regionName) ?? 0;
      if (startKeyCost > 0) continue;
      if (!reachable.has(regionName)) {
        reachable.add(regionName);
        queue.push(regionName);
      }
    }

    while (queue.length > 0) {
      const region = queue.shift()!;
      const regionLogic = this.regions[region];
      if (!regionLogic?.exits) continue;

      for (const { exit, meta } of this.getRegionExits(region)) {
        if (!exit.to) continue;
        if (meta.isOverworld || reachable.has(exit.to)) continue;
        if (meta.isSKDoor) continue;

        const status = evaluator.evaluateWorldLogic(exit.requirements, {
          regionName: region,
          dungeonId: this.dungeonId,
          crystalStates: new Set<CrystalSwitchState>(["orange"]),
          linkState: "link",
          assumeSmallKey: false,
          assumeBigKey: this.effectivelyHasBigKey,
        });

        if (status !== "unavailable") {
          reachable.add(exit.to);
          queue.push(exit.to);
        }
      }
    }

    return reachable;
  }

  /**
   * Pre-compute adjacency graph for preComputeReachableWithout.
   * Maps each region to passable internal exits, computed with fixed-point
   * iteration to handle canReach ordering dependencies.
   */
  private preComputeReachableWithoutAdj(
    ctx: DungeonContext,
    entryRegions: Map<string, { linkState: LinkState }>,
    entryKeyCost: Map<string, number>,
    evaluator: RequirementEvaluator,
  ): { adj: Map<string, { exitName: string; to: string }[]>; entrySet: Set<string> } {
    const entrySet = new Set<string>();
    for (const [regionName] of entryRegions) {
      const startKeyCost = entryKeyCost.get(regionName) ?? 0;
      if (startKeyCost > 0) continue;
      entrySet.add(regionName);
    }

    // Compute full reachability with all doors (fixed-point for canReach deps).
    const fullReachable = new Set<string>(entrySet);
    let changed = true;
    const adj = new Map<string, { exitName: string; to: string }[]>();

    while (changed) {
      changed = false;
      for (const region of fullReachable) {
        const regionLogic = this.regions[region];
        if (!regionLogic?.exits) continue;
        const regionState = ctx.reachable.get(region);

        if (!adj.has(region)) adj.set(region, []);
        const regionAdj = adj.get(region)!;

        for (const { name: exitName, exit, meta } of this.getRegionExits(region)) {
          if (!exit.to) continue;
          if (meta.isOverworld) continue;
          if (regionAdj.some((e) => e.exitName === exitName)) continue;

          const status = evaluator.evaluateWorldLogic(exit.requirements, {
            regionName: region,
            dungeonId: this.dungeonId,
            crystalStates: new Set<CrystalSwitchState>(["orange", "blue"]),
            linkState: regionState?.linkState ?? "link",
            assumeSmallKey: true,
            assumeBigKey: this.effectivelyHasBigKey,
            canReachRegion: (targetRegion: string) => {
              if (this.regions[targetRegion]?.type === "Dungeon") {
                return fullReachable.has(targetRegion) ? "available" : "unavailable";
              }
              return "available";
            },
          });

          if (status !== "unavailable") {
            regionAdj.push({ exitName, to: exit.to });
            if (!fullReachable.has(exit.to)) {
              fullReachable.add(exit.to);
              changed = true;
            }
          }
        }
      }
    }

    return { adj, entrySet };
  }

  private preComputeReachableWithout(
    deferredDoor: string,
    adj: Map<string, { exitName: string; to: string }[]>,
    entrySet: Set<string>,
  ): Set<string> {
    // Simple BFS on pre-computed adjacency, skipping the deferred door exit
    const reachable = new Set<string>(entrySet);
    const queue = [...entrySet];

    while (queue.length > 0) {
      const region = queue.shift()!;
      const edges = adj.get(region);
      if (!edges) continue;

      for (const { exitName, to } of edges) {
        if (exitName === deferredDoor) continue;
        if (reachable.has(to)) continue;
        reachable.add(to);
        queue.push(to);
      }
    }

    return reachable;
  }

  private propagateMaxKeysThroughCanReach(ctx: DungeonContext): void {
    // Propagate elevated maxKeysUsed through canReach deps and parent-child edges.
    let changed = true;
    let iterations = 0;
    const maxIterations = 20;

    while (changed && iterations < maxIterations) {
      changed = false;
      iterations++;

      // Phase 1: Propagate through canReach dependencies
      for (const [regionName] of ctx.regionMinKeysUsed) {
        const regionLogic = this.regions[regionName];
        if (!regionLogic?.exits) continue;

        for (const exit of Object.values(regionLogic.exits)) {
          if (!exit.to || !this.regions[exit.to]) continue;
          if (this.regions[exit.to]?.type !== "Dungeon") continue;

          // Find canReach dependencies
          const canReachTargets = this.findCanReachTargets(exit.requirements as unknown as Record<string, unknown>);

          for (const target of canReachTargets) {
            const targetMaxKeys = ctx.regionMaxKeysUsed.get(target);
            const targetMinKeys = ctx.regionMinKeysUsed.get(target);

            // Only propagate if the target has elevated maxKeysUsed
            if (targetMaxKeys === undefined) continue;
            if (targetMinKeys !== undefined && targetMaxKeys <= targetMinKeys) continue;

            // The exit.to region should have maxKeysUsed >= targetMaxKeys
            const currentMaxKeys = ctx.regionMaxKeysUsed.get(exit.to);
            if (currentMaxKeys === undefined || targetMaxKeys > currentMaxKeys) {
              ctx.regionMaxKeysUsed.set(exit.to, targetMaxKeys);
              changed = true;
            }
          }
        }
      }

      // Phase 2: Propagate to children with elevated parent maxKeysUsed
      for (const [regionName] of ctx.regionMinKeysUsed) {
        const regionMaxKeys = ctx.regionMaxKeysUsed.get(regionName);
        const regionMinKeys = ctx.regionMinKeysUsed.get(regionName);

        // Only propagate if this region has elevated maxKeysUsed
        if (regionMaxKeys === undefined) continue;
        if (regionMinKeys !== undefined && regionMaxKeys <= regionMinKeys) continue;

        const regionLogic = this.regions[regionName];
        if (!regionLogic?.exits) continue;

        for (const exit of Object.values(regionLogic.exits)) {
          if (!exit.to || !this.regions[exit.to]) continue;
          if (this.regions[exit.to]?.type !== "Dungeon") continue;

          const childMinKeys = ctx.regionMinKeysUsed.get(exit.to);
          const childMaxKeys = ctx.regionMaxKeysUsed.get(exit.to);

          // Propagate if child's minKeys >= parent's and child has no BFS-set maxKeys
          if (childMinKeys !== undefined && regionMinKeys !== undefined && childMinKeys >= regionMinKeys) {
            if (childMaxKeys === undefined) {
              ctx.regionMaxKeysUsed.set(exit.to, regionMaxKeys);
              changed = true;
            }
          }
        }
      }
    }
  }

  private findCanReachTargets(requirements: Record<string, unknown>): string[] {
    // Memoized: the requirements object is part of the immutable regions graph
    // so its canReach|X targets never change for the lifetime of this traverser.
    if (requirements && typeof requirements === "object") {
      const cached = this.canReachTargetsCache.get(requirements);
      if (cached) return cached;
    }

    const targets: string[] = [];
    const search = (obj: unknown): void => {
      if (typeof obj === "string") {
        if (obj.startsWith("canReach|")) targets.push(obj.slice("canReach|".length));
      } else if (Array.isArray(obj)) {
        for (const item of obj) search(item);
      } else if (typeof obj === "object" && obj !== null) {
        for (const value of Object.values(obj)) search(value);
      }
    };
    search(requirements);

    if (requirements && typeof requirements === "object") {
      this.canReachTargetsCache.set(requirements, targets);
    }
    return targets;
  }

  private getDoorPairKey(from: string, to: string): string {
    return from < to ? `${from}|${to}` : `${to}|${from}`;
  }

  /** Single-pass detection of both smallkey and bigkey references in a requirement tree. */
  private detectKeyTypes(req: LogicState | string | undefined): { isSK: boolean; isBK: boolean } {
    let isSK = false;
    let isBK = false;
    const walk = (r: unknown): void => {
      if (isSK && isBK) return;
      if (!r) return;
      if (r === "smallkey") { isSK = true; return; }
      if (r === "bigkey") { isBK = true; return; }
      if (typeof r !== "object") return;
      const o = r as Record<string, unknown>;
      if (o.always) walk(o.always);
      if (o.logical) walk(o.logical);
      if (Array.isArray(o.allOf)) for (const x of o.allOf) walk(x);
      if (Array.isArray(o.anyOf)) for (const x of o.anyOf) walk(x);
    };
    walk(req);
    return { isSK, isBK };
  }

  private smallKeysInRegion(regionName: string): string[] {
    const cached = this.smallKeysCache.get(regionName);
    if (cached) return cached;

    const region = this.regions[regionName];
    if (!region) { this.smallKeysCache.set(regionName, []); return []; }
    const locationKeys: string[] = [];
    for (const [locationName, location] of Object.entries(region.locations)) {
      if (this.isKeyLocation(locationName)) {
        const status = this.requirementEvaluator.evaluateWorldLogic(location.requirements, {
          regionName,
          dungeonId: this.dungeonId,
          crystalStates: new Set<CrystalSwitchState>(),
          linkState: "link",
        });
        if (status === "available" || status === "possible" || status === "ool") {
          locationKeys.push(locationName);
        }
      }
    }
    this.smallKeysCache.set(regionName, locationKeys);
    return locationKeys;
  }

  private isKeyLocation(name: string): boolean {
    // Inverse logic: when ARE keys still here (i.e. not shuffled out)?
    const pottery = this.state.settings.pottery;
    const drops = this.state.settings.enemyDrop;
    if (name.endsWith("Pot Key") || name.includes("Hammer Block Key Drop")) {
      return !isPotteryKeyShuffle(pottery);
    }
    if (name.includes("Key Drop") && !name.includes("Hammer Block Key Drop") && !name.includes("Big Key Drop")) {
      return drops === "none";
    }
    return false;
  }

  /**
   * Count pot/keydrop key locations in this dungeon that are being shuffled
   * (i.e., no longer guaranteed in-place by current settings).
   * This is used to determine if pottery-mode contention applies to this dungeon.
   */
  private shuffledKeysInDungeon(ctx: DungeonContext): number {
    const potShuffled = isPotteryKeyShuffle(this.state.settings.pottery);
    const dropsShuffled = this.state.settings.enemyDrop !== "none";
    let count = 0;
    for (const regionName of ctx.reachable.keys()) {
      const region = this.regions[regionName];
      if (!region?.locations) continue;
      for (const locationName of Object.keys(region.locations)) {
        if (locationName.endsWith("Pot Key") || locationName.includes("Hammer Block Key Drop")) {
          if (potShuffled) count++;
        } else if (locationName.includes("Key Drop") && !locationName.includes("Hammer Block Key Drop")) {
          if (dropsShuffled) count++;
        }
      }
    }
    return count;
  }

  private toggleCrystalState(state: CrystalSwitchState): CrystalSwitchState {
    if (state === "orange") return "blue";
    if (state === "blue") return "orange";
    return "unknown";
  }

  private hasCrystalSwitch(regionName: string): boolean {
    const region = this.regions[regionName];
    return region?.locations?.["Crystal_Switch"] !== undefined;
  }

  private canHitCrystalSwitch(regionName: string, ctx: EvaluationContext): boolean {
    const region = this.regions[regionName];
    const switchLoc = region?.locations?.["Crystal_Switch"];
    if (!switchLoc) return false;
    const status = this.requirementEvaluator.evaluateWorldLogic(switchLoc.requirements, ctx);
    return status !== "unavailable" && status !== "information";
  }

  /** Find the source region of a door exit using the pre-built cache. */
  private findDoorSourceRegion(doorExitName: string): string | undefined {
    return this.exitToSourceRegion.get(doorExitName);
  }

  /**
   * Find the reverse direction of a bidirectional key door using the
   * canonical door pair already known to ExitMeta.
   */
  private findReverseDoor(doorName: string, pendingDoors: string[]): string | undefined {
    const sourceRegion = this.exitToSourceRegion.get(doorName);
    if (!sourceRegion) return undefined;
    const destRegion = this.regions[sourceRegion]?.exits?.[doorName]?.to;
    if (!destRegion) return undefined;
    const destExits = this.regions[destRegion]?.exits;
    if (!destExits) return undefined;
    for (const otherDoor of pendingDoors) {
      if (otherDoor === doorName) continue;
      if (this.exitToSourceRegion.get(otherDoor) !== destRegion) continue;
      if (destExits[otherDoor]?.to !== sourceRegion) continue;
      const meta = this.exitMeta.get(`${destRegion}|${otherDoor}`);
      if (meta?.isSKDoor) return otherDoor;
    }
    return undefined;
  }
}
