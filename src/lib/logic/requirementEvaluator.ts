import type { CrystalSwitchState, LinkState, LogicRequirement, LogicState, LogicStatus, RegionLogic, WorldLogic } from "@/data/logic/logicTypes";
import type { GameState } from "@/data/logic/logicTypes";
import { getLogicStateForWorld, minimumStatus, maximumStatus } from "./logicHelpers";
import { DungeonsData } from "@/data/dungeonData";

export interface EvaluationContext {
  dungeonId?: string;
  regionName?: string;
  linkState?: LinkState;
  crystalStates?: Set<CrystalSwitchState>;
  assumeSmallKey?: boolean;
  assumeBigKey?: boolean;
  canReachRegion?: (regionName: string) => LogicStatus;
  canReachFromRegion?: (sourceRegionName: string, targetRegionName: string) => LogicStatus;
  /** OWR: Override world state for requirement evaluation on tiles whose effective
   *  world differs from the global setting (e.g., flipped tiles). */
  effectiveWorldState?: string;
  /** Accumulates reason keys whenever "ool" (sequence breaks) or "possible" (static key assumptions) is returned. */
  reasons?: Set<string>;
}

/** Per-traversal state for static key logic, shared by reference between all evaluators of a traversal. */
export interface StaticKeyRuntime {
  /** Small keys that may still be found in reachable unchecked locations (in-dungeon keys only), per dungeon */
  extraKeys: Record<string, number>;
}

export interface RequirementEvaluatorOptions {
  staticKeys?: StaticKeyRuntime;
  /** All-items evaluators treat every static key requirement as met */
  assumeAllStaticKeys?: boolean;
  /** canReachFrom for contexts that don't carry one (dungeon traversal), answered by the overworld traverser */
  canReachFrom?: (sourceRegionName: string, targetRegionName: string) => LogicStatus;
}

export class RequirementEvaluator {
  private state: GameState;
  private regions?: Record<string, RegionLogic>;
  private options: RequirementEvaluatorOptions;

  constructor(state: GameState, regions?: Record<string, RegionLogic>, options: RequirementEvaluatorOptions = {}) {
    this.state = state;
    this.regions = regions;
    this.options = options;
  }

  /** Universal small keys: the player is assumed to have as many small keys as they need. */
  private hasUnlimitedSmallKeys(): boolean {
    return this.state.settings.wildSmallKeys === "universal";
  }

  /** Chest keys collected for a dungeon; static key logic never counts vanilla key drops or pot keys. */
  private collectedChestKeys(dungeonId: string): number {
    const collected = this.state.dungeons[dungeonId]?.smallKeys ?? 0;
    return Math.min(collected, DungeonsData[dungeonId]?.totalLocations?.smallkeys ?? collected);
  }

  public evaluateWorldLogic(worldLogic: WorldLogic, ctx: EvaluationContext): LogicStatus {
    const logicState = getLogicStateForWorld(this.state, worldLogic, ctx.effectiveWorldState);
    if (!logicState) {
      return "unavailable";
    }
    return this.evaluateLogicState(logicState, ctx);
  }

  public evaluateLogicState(logicState: LogicState, ctx: EvaluationContext): LogicStatus {
    // Evaluate 'always' first — this is the hard gate. If the status-aware
    // evaluation returns unavailable, check information before giving up.
    if ("always" in logicState && logicState.always) {
      const alwaysStatus = this.evaluateRequirement(logicState.always, ctx);
      if (alwaysStatus === "unavailable") {
        // Can't reach at all — but can we at least see the item?
        if ("information" in logicState && logicState.information) {
          const infoStatus = this.evaluateRequirement(logicState.information, ctx);
          if (infoStatus !== "unavailable") return "information";
        }
        return "unavailable";
      }
      // The always block's status caps everything below it.
      // If always is "ool", even a fully-met logical block can't be better than "ool".
      // If always is "possible", same cap.

      if ("logical" in logicState && logicState.logical) {
        const logicalStatus = this.evaluateRequirement(logicState.logical, ctx);
        if (logicalStatus !== "unavailable") {
          // Logical met — cap at always status (available stays available, ool stays ool)
          return minimumStatus(alwaysStatus, logicalStatus);
        }
      } else if (!("logical" in logicState)) {
        // No logical tier defined — always block alone determines status
        return alwaysStatus;
      }

      // Logical not met (or unavailable). Check required tier.
      if ("required" in logicState && logicState.required) {
        const requiredStatus = this.evaluateRequirement(logicState.required, ctx);
        if (requiredStatus !== "unavailable") {
          // Cap at "ool" since this is the required (out-of-logic) tier
          return minimumStatus(alwaysStatus, minimumStatus("ool", requiredStatus));
        }
      }
      // Always met but neither logical nor required met → possible
      return minimumStatus(alwaysStatus, "possible");
    }

    // No always block — evaluate logical/required directly
    if ("logical" in logicState && logicState.logical) {
      const logicalStatus = this.evaluateRequirement(logicState.logical, ctx);
      if (logicalStatus !== "unavailable") {
        return logicalStatus;
      }
    } else if (!("logical" in logicState) && !("required" in logicState)) {
      return "available";
    }

    if ("required" in logicState && logicState.required) {
      const requiredStatus = this.evaluateRequirement(logicState.required, ctx);
      if (requiredStatus !== "unavailable") {
        return minimumStatus("ool", requiredStatus);
      }
    }

    // Check information tier: player can see the item but not obtain it
    if ("information" in logicState && logicState.information) {
      const infoStatus = this.evaluateRequirement(logicState.information, ctx);
      if (infoStatus !== "unavailable") {
        return "information";
      }
    }

    return "unavailable";
  }

  public evaluateRequirement(req: LogicRequirement, ctx: EvaluationContext): LogicStatus {
    if (!req) return "available";

    // Handle Strings (e.g., "bomb", "canReach|Light World", "keys|2")
    if (Array.isArray(req) && req.length === 1) {
      req = req[0];
    }
    if (typeof req === "string") {
      if (req.includes("|")) {
        return this.resolveComplex(req, ctx);
      }
      return this.resolveSimple(req, ctx);
    }

    // Handle Objects (allOf / anyOf)
    if (typeof req === "object" && req !== null) {
      // allOf: status is the minimum (worst) of all children
      let allOfStatus: LogicStatus = "available";
      if ("allOf" in req && req.allOf) {
        for (const r of req.allOf) {
          allOfStatus = minimumStatus(allOfStatus, this.evaluateRequirement(r, ctx));
          if (allOfStatus === "unavailable") return "unavailable"; // short-circuit
        }
      }

      // anyOf: status is the maximum (best) of all children
      if ("anyOf" in req && Array.isArray(req.anyOf) && req.anyOf.length > 0) {
        let anyOfStatus: LogicStatus = "unavailable";
        for (const r of req.anyOf) {
          anyOfStatus = maximumStatus(anyOfStatus, this.evaluateRequirement(r, ctx));
          if (anyOfStatus === "available") break; // short-circuit
        }
        // The anyOf result is also capped by the allOf result
        return minimumStatus(allOfStatus, anyOfStatus);
      }

      return allOfStatus;
    }

    return "available";
  }

  private hasItem(itemName: string): boolean {
    const items = this.state.items;
    return items[itemName]?.amount > 0;
  }

  /** Boolean→LogicStatus conversion */
  private boolToStatus(val: boolean): LogicStatus {
    return val ? "available" : "unavailable";
  }

  /** Check if a resolveSimple condition is met (not unavailable). For use in boolean contexts. */
  private met(condition: string, ctx: EvaluationContext): boolean {
    return this.resolveSimple(condition, ctx) !== "unavailable";
  }

  // Cached boss killability per linkState (computed lazily, immutable for a given state)
  private _bossesKillCache: Partial<Record<LinkState, Record<string, boolean>>> = {};

  private bossesKillStatus(ctx: EvaluationContext) {
    const linkState: LinkState = ctx.linkState ?? "link";
    const cached = this._bossesKillCache[linkState];
    if (cached) return cached;
    const killableBosses: Record<string, boolean> = {};
    const subCtx: EvaluationContext = { ...ctx, linkState };
    const m = (c: string) => this.met(c, subCtx);
    const cx = (c: string) => this.resolveComplex(c, subCtx) !== "unavailable";

    killableBosses["armos"] = m("melee_bow") || m("boomerang") || m("cane") || m("rod");

    killableBosses["lanmolas"] = m("melee_bow") || m("somaria") || (m("bomb") && m("byrna")) || m("rod");

    killableBosses["moldorm"] = m("melee");

    killableBosses["helmasaurking"] = m("melee_bow") && (m("bomb") || m("hammer"));

    // TODO: Close enough for now (ArrghusDefeatRule)
    killableBosses["arrghus"] = m("hookshot") && (m("melee") || (m("bow") && m("rod")) || (m("bomb") && m("rod") && (this.getBottleCount() > 1 || (this.getBottleCount() > 0 && m("magic")))));

    killableBosses["mothula"] = m("melee") || (cx("canExtendMagic|10") && m("firerod")) || (cx("canExtendMagic|16") && m("cane"));

    killableBosses["blind"] = m("melee") || m("cane");

    killableBosses["kholdstare"] = m("canBurnThingsMaybeSwordless") && ((m("firerod") && cx("canExtendMagic|20")) || m("melee"));
    // TODO: Add swordless logic

    killableBosses["vitreous"] = m("melee") || (m("bow") && m("bomb"));

    killableBosses["trinexx"] =
      m("firerod") && m("icerod") && (m("hammer") || this.state.items.sword.amount > 2 || (this.state.items.sword.amount == 2 && cx("canExtendMagic|16")) || (this.state.items.sword.amount == 1 && cx("canExtendMagic|32")));

    killableBosses["agahnim"] = m("melee") || m("net");
    killableBosses["agahnim2"] = m("melee") || m("net");
    killableBosses["bnc"] = true;

    this._bossesKillCache[linkState] = killableBosses;
    return killableBosses;
  }

  private getBottleCount(): number {
    let count = 0;
    for (let i = 1; i <= 4; i++) {
      if (this.hasItem(`bottle${i}`)) count++;
    }
    return count;
  }

  private getCrystalCount(): number {
    return Object.values(this.state.dungeons).filter((d) => d.prizeCollected && (d.prize === "crystal" || d.prize === "redCrystal")).length;
  }

  private getRedCrystalCount(): number {
    return Object.values(this.state.dungeons).filter((d) => d.prizeCollected && d.prize === "redCrystal").length;
  }

  private getPendantCount(): number {
    return Object.values(this.state.dungeons).filter((d) => d.prizeCollected && (d.prize === "pendant" || d.prize === "greenPendant")).length;
  }

  private resolveSimple(condition: string, ctx: EvaluationContext): LogicStatus {
    const items = this.state.items;
    const bunnyUsableItems = ['lantern', 'book', 'mirror', 'boots']
    let killableBosses;

    // Other complex checks
    switch (condition) {
      case "agahnim":
        return this.boolToStatus(this.state.dungeons["ct"].bossDefeated);
      case "agahnim2":
        return this.boolToStatus(this.state.dungeons["gt"].bossDefeated);
      case "bomb":
        if (ctx.linkState !== "link") return "unavailable";
        return this.boolToStatus(this.hasItem("bomb") || this.hasItem("bombcapacity"));
      case "bottle":
        return this.boolToStatus(this.getBottleCount() > 0);
      case "bow":
        // Bow requires 3 to use (1 is empty bow, 2 is only silvers, 3+ is bow + ammo)
        if (ctx.linkState !== "link") return "unavailable";
        return this.boolToStatus(items.bow.amount > 2);
      case "lantern":
        if (items.lantern.amount > 0) {
          return "available";
        }
        if (this.state.settings.sequenceBreaks.canNavigateDarkRooms) {
          ctx.reasons?.add("canNavigateDarkRooms");
          return "ool";
        }
        return "unavailable";
      case "canFlute":
      case "flute":
        if (items.flute.amount == 0) {
          return "unavailable";
        }
        if (items.flute.amount >= 2 || this.state.settings.activatedFlute || this.state.settings.worldState === "inverted" || this.state.settings.worldState === "standverted") {
          return "available";
        }
        return this.resolveComplex("canReach|Kakariko Village", ctx);
      case "cane":
        if (ctx.linkState !== "link") return "unavailable";
        return this.boolToStatus(this.hasItem("somaria") || this.hasItem("byrna"));
      case "rod":
        if (ctx.linkState !== "link") return "unavailable";
        return this.boolToStatus(this.hasItem("firerod") || this.hasItem("icerod"));
      case "melee":
        return this.boolToStatus(this.hasItem("sword") || (this.hasItem("hammer") && (ctx.linkState === "link")));
      case "melee_bow":
        return maximumStatus(this.resolveSimple("melee", ctx), this.resolveSimple("bow", ctx));
      case "melee_bow_bomb":
        return maximumStatus(this.resolveSimple("melee_bow", ctx), this.resolveSimple("bomb", ctx));
      case "melee_bow_bomb_cane":
        return maximumStatus(this.resolveSimple("melee_bow_bomb", ctx), this.resolveSimple("cane", ctx));
      case "mitts":
        return this.boolToStatus(items.glove.amount > 1);
      case "mirrorshield":
        return this.boolToStatus(items.shield.amount > 2);
      case "swordbeams":
        return this.boolToStatus(items.sword.amount > 1);
      case "temperedSword":
        return this.boolToStatus(items.sword.amount >= 3);
      case "goldSword":
        return this.boolToStatus(items.sword.amount >= 4);
      case "greenPendant":
        // If the player has 3 pendants, we assume they have the green one
        return this.boolToStatus((Object.values(this.state.dungeons).some((d) => d.prizeCollected && d.prize === "greenPendant")) || this.getPendantCount() >= 3) ;
      case "canPullPedestal":
        return this.boolToStatus(this.getPendantCount() >= 3);
      case "canUseSilverArrows":
        return this.boolToStatus(items.bow.amount >= 4);
      case "canUseMedallionPad":
        // Using a medallion needs Link: a bunny (no Moon Pearl) cannot use items
        if (ctx.linkState === "bunny" || ctx.linkState === "superbunny") return "unavailable";
        return this.boolToStatus(this.hasItem("sword")); // || TODO: Add swordless logic
      case "canTakeDamage":
        if (ctx.linkState === "superbunny") return "unavailable";
        return "available"; // TODO: Add logic for OHKO
      // Enemies and Bosses
      case "canKillSomeBosses":
        killableBosses = this.bossesKillStatus(ctx);
        return this.boolToStatus(Object.values(killableBosses).some((v) => v));
      case "canKillBoss":
        killableBosses = this.bossesKillStatus(ctx);
        if (Object.values(killableBosses).every((v) => v)) {
          return "available";
        }
        if (ctx.dungeonId) {
          const dungeon = this.state.dungeons[ctx.dungeonId];
          if (dungeon.boss === "unknown" || dungeon.boss === "compass") {
            return Object.values(killableBosses).some((v) => v) ? "information" : "unavailable";
          }
          return this.boolToStatus(killableBosses[dungeon.boss]);
        }
        return "unavailable";
      case "canKillMostEnemies":
        return maximumStatus(this.resolveSimple("melee_bow", ctx), this.resolveSimple("cane", ctx), this.resolveSimple("firerod", ctx));
      case "canKillOrExplodeMostEnemies":
        return maximumStatus(this.resolveSimple("canKillMostEnemies", ctx), this.resolveSimple("bomb", ctx));
      case "canKillHookableEneimies":
        return maximumStatus(this.resolveSimple("canKillOrExplodeMostEnemies", ctx), this.resolveSimple("hookshot", ctx));
      case "canFightAgahnim":
        killableBosses = this.bossesKillStatus(ctx);
        return this.boolToStatus(killableBosses["agahnim"]);

      case "canLightFires":
        return this.boolToStatus(this.hasItem("firerod") || this.hasItem("lantern"));

      case "canTorchRoomNavigate":
        // TODO: (items.firerod && !isDoorsBranch() && flags.entrancemode === "N");
        return maximumStatus(this.resolveSimple("lantern", ctx), this.boolToStatus(this.hasItem("firerod")));
      case "canDefeatCurtains":
        return this.boolToStatus(this.hasItem("sword")); // TODO: Add swordless logic
      case "canBurnThings":
      case "canBurnThingsMaybeSwordless": // TODO: Differentiate swordless logic
        return this.boolToStatus(this.hasItem("firerod") || (this.hasItem("bombos") && this.hasItem("sword")));
      case "canHitSwitch":
        return maximumStatus(this.resolveSimple("melee_bow", ctx), this.resolveSimple("rod", ctx), this.resolveSimple("cane", ctx), this.resolveSimple("hookshot", ctx), this.resolveSimple("bomb", ctx), this.resolveSimple("boomerang", ctx));
      case "canDestroyEnergyBarrier":
        return this.resolveSimple("swordbeams", ctx);
      case "canBreakTablets":
        return minimumStatus(this.resolveSimple("swordbeams", ctx), this.resolveSimple("book", ctx)); // TODO: Add swordless logic
      case "canHitRangedSwitch":
        // Previous didnt have beams, but did have rods
        return maximumStatus(this.resolveSimple("bomb", ctx), this.resolveSimple("bow", ctx), this.resolveSimple("boomerang", ctx), this.resolveSimple("rod", ctx), this.resolveSimple("swordbeams", ctx), this.resolveSimple("somaria", ctx));
      case "canGetBonkableItem":
        return maximumStatus(this.resolveSimple("boots", ctx), minimumStatus(this.resolveSimple("quake", ctx), this.resolveSimple("sword", ctx)));
      case "canCrossEnergyBarrier":
        return maximumStatus(this.resolveSimple("swordbeams", ctx), this.boolToStatus(this.hasItem("cape"))); // || TODO: Add swordless logic
      case "canOpenGT":
        if (this.state.settings.gtOpen === "locksmith") {
          return this.resolveSimple("canCollectLocksmith", ctx);
        } else if (Number(this.state.settings.gtOpen) >= 0) {
          return this.boolToStatus(this.getCrystalCount() >= Number(this.state.settings.gtOpen));
        }
        return "unavailable";
      case "canBuyBigBombMaybe":
      case "canBuyBigBomb":
        // If the player has 7 crystals, we assume they have the 2 red ones
        return this.boolToStatus((this.getRedCrystalCount() >= 2) || this.getCrystalCount() >= 7);
      case "canOpenTR":
        return minimumStatus(this.resolveComplex("medallion|tr", ctx), this.resolveComplex("canReach|Turtle Rock Ledge", ctx), this.resolveSimple("canUseMedallionPad", ctx));
      case "canOpenMM":
        return minimumStatus(this.resolveComplex("medallion|mm", ctx), this.resolveComplex("canReach|Mire Area", ctx), this.resolveSimple("canUseMedallionPad", ctx));
      // Followers
      case "canCollectOldMan":
        // TODO Follower shuffle logic
        return this.resolveComplex("canReach|Old Man Cave (West)", ctx);
      case "canRescueOldMan":
        // Optional assumption: collecting the Old Man's item proves he was rescued, so his S&Q spot is
        // reachable even if the rescue caves have not been placed (entrance shuffle).
        if (this.state.settings.assumeOldManOnCollect && this.state.checks?.["Old Man"]?.checked) return "available";
        return minimumStatus(this.resolveSimple("canCollectOldMan", ctx), this.resolveComplex("canReachFrom|Old Man Cave (West)|Old Man Drop Off", ctx));
      case "canCollectKiki":
        // TODO Follower shuffle logic
        // Kiki must be picked up as Link. Only evaluated at the Palace of Darkness screen, so the link
        // state there decides it: no Moon Pearl needed where the Dark World is home (inverted, flipped tiles).
        if (ctx.linkState === "bunny") return "unavailable";
        return this.resolveComplex("canReach|Palace of Darkness Area", ctx);
      case "canOpenPod":
        return minimumStatus(this.resolveSimple("canCollectKiki", ctx), this.resolveComplex("canReach|Palace of Darkness Area", ctx));
      case "canCollectLocksmith":
        // TODO Follower shuffle logic
        return this.resolveComplex("canReach|Middle Aged Man", ctx);
      case "canCollectFrog":
        // TODO Follower shuffle logic
        return this.resolveComplex("canReach|Frog Prison", ctx);
      case "canRescueBlacksmith":
        return minimumStatus(this.resolveSimple("canCollectFrog", ctx), this.resolveComplex("canReach|Blacksmiths Hut", ctx));
      case "canCollectPurpleChest":
        // TODO Follower shuffle logic
        return minimumStatus(this.resolveComplex("canReach|Hammer Pegs Area", ctx), this.resolveSimple("canRescueBlacksmith", ctx));
      case "canDeliverPurpleChest":
        return minimumStatus(this.resolveSimple("canCollectPurpleChest", ctx), this.resolveComplex("canReach|Middle Aged Man", ctx));
      case "canCollectBigBomb":
        // TODO Follower shuffle logic
        return minimumStatus(this.resolveComplex("canReach|Big Bomb Shop", ctx), this.resolveSimple("canBuyBigBomb", ctx));
      case "canOpenPyramidFairy":
        return minimumStatus(
          this.resolveSimple("canCollectBigBomb", ctx),
          this.state.settings.followerShuffle || ["inverted", "standverted"].includes(this.state.settings.worldState) ? this.resolveComplex("canReach|Pyramid Area", ctx) : this.resolveComplex("canReachFrom|Big Bomb Shop|Pyramid Area", ctx),
        );
      case "canOpenTTAttic":
        return minimumStatus(this.resolveComplex("canReach|Thieves Attic", ctx), this.resolveSimple("bomb", ctx));
      case "canCollectBlind":
        // TODO Follower shuffle logic
        return this.resolveComplex("canReach|Thieves Blind's Cell Interior", ctx);
      case "canRevealBlind":
        return minimumStatus(this.resolveSimple("canOpenTTAttic", ctx), this.resolveSimple("canCollectBlind", ctx), this.resolveComplex("canReach|Thieves Boss", ctx));
      case "canDrainDam": {
        const damStatus = this.resolveComplex("canReach|Dam", ctx);
        if (this.state.settings.entranceMode === "none") {
          return minimumStatus(damStatus, this.boolToStatus(this.hasItem("mirror")));
        }
        return damStatus;
      }
      case "isPyramidOpen":
        // TODO: Check for fast ganon
        return this.resolveSimple("agahnim2", ctx);
      case "canBeatGanon":
        // TODO: check for crystal requirement based on settings
        return this.resolveSimple("agahnim2", ctx);

      case "orangeSwitchDown":
        return this.boolToStatus(ctx.crystalStates?.has("orange") ?? false);

      case "blueSwitchDown":
        return this.boolToStatus(ctx.crystalStates?.has("blue") ?? false);
      case "smallkey":
        // Universal keys: unlimited. In dungeon keys: logically assumed to have access to all of them.
        if (this.state.settings.wildSmallKeys !== "wild") {
          return "available";
        }
        return this.boolToStatus(ctx.assumeSmallKey ?? false);

      case "bigkey":
        // For key counting algorithms (Dijkstra/BFS), assume big key is available
        if (ctx.assumeBigKey) {
          return "available";
        }
        if (!this.state.settings.wildBigKeys) {
          // TODO: Check that we can access at least one chest in the dungeon
          return "available";
        }
        if (ctx.dungeonId) {
          // HC Exception. TODO maybe harden to check can kill? Pots should always allow
          const totLocs = DungeonsData[ctx.dungeonId]?.totalLocations;
          if (totLocs?.bigkeydrops && !totLocs?.bigkey && this.state.settings.enemyDrop === "none") {
            return "available";
          }
          return this.boolToStatus(this.state.dungeons[ctx.dungeonId]?.bigKey ?? false);
        }
        return "unavailable";
      case "canAvoidLasers":
        return this.boolToStatus(items.shield.amount >= 3 || this.hasItem("cape") || this.hasItem("byrna"));

      case "canClearRoom": {
        if (!ctx.regionName || !this.regions) return "available";
        const region = this.regions[ctx.regionName];
        if (!region?.locations) return "available";
        let clearStatus: LogicStatus = "available";
        for (const loc of Object.values(region.locations)) {
          if (!loc.type) continue;
          clearStatus = minimumStatus(clearStatus, this.resolveSimple(`canKill${loc.type}`, ctx));
          if (clearStatus === "unavailable") return "unavailable";
        }
        return clearStatus;
      }

      // Icerod can kill
      case "canKillGreenGuard":
        return this.boolToStatus(this.met("icerod", ctx) || this.met("melee_bow_bomb_cane", ctx));

      // Hookshot can kill
      case "canKillBabasu":
      case "canKillBlueBari":
      case "canKillCricketRat":
      case "canKillHover":
      case "canKillMiniMoldorm":
      case "canKillPengator":
      case "canKillPopo":
      case "canKillPopo2":
      case "canKillRedBari":
        return this.boolToStatus(this.met("hookshot", ctx) || this.met("melee_bow_bomb_cane", ctx));

      // Boomerang can kill
      case "canKillStalfos":
      case "canKillFloatingSkull":
        return this.boolToStatus(this.met("boomerang", ctx) || this.met("melee_bow_bomb_cane", ctx));

      case "canKillStalfosKnight":
        return this.boolToStatus(this.met("boomerang", ctx) || this.met("melee", ctx) || this.met("bomb", ctx));

      // No bow
      case "canKillGibdo":
        return this.resolveSimple("melee", ctx);

      // Melee only
      case "canKillHardhatBeetle":
        return this.resolveSimple("melee", ctx);

      // No bombs
      case "canKillSluggula":
      case "canKillWizzrobe":
        return maximumStatus(this.resolveSimple("melee_bow", ctx), this.resolveSimple("cane", ctx), this.resolveSimple("firerod", ctx), minimumStatus(this.resolveSimple("icerod", ctx), this.resolveSimple("hookshot", ctx)));

      case "canKillBallNChain":
      case "canKillBlob":
      case "canKillBlueArcher":
      case "canKillBlueGuard":
      case "canKillBluesainBolt":
      case "canKillBlueZazak":
      case "canKillDebirando":
      case "canKillDebirandoPit":
      case "canKillGibo":
      case "canKillGreenEyegore":
      case "canKillGreenKnifeGuard":
      case "canKillKodongo":
      case "canKillLeever":
      case "canKillMiniHelmasaur":
      case "canKillPokey":
      case "canKillRedJavelinGuard":
      case "canKillRedSpearGuard":
      case "canKillRedZazak":
      case "canKillSnake":
        return this.resolveSimple("melee_bow_bomb_cane", ctx);

      // Requires bow
      case "canKillRedEyegore":
        return this.resolveSimple("bow", ctx);

      // Hammer melee
      case "canKillTerrorpin":
        return this.boolToStatus(this.hasItem("hammer") && this.met("melee_bow", ctx));

      case "canIceBreak":
        if (this.state.settings.sequenceBreaks.canIceBreak && this.hasItem("somaria")) { ctx.reasons?.add("canIceBreak"); return "ool"; }
        return "unavailable";

      case "canHover":
        if (this.state.settings.sequenceBreaks.canHover && this.hasItem("boots")) { ctx.reasons?.add("canHover"); return "ool"; }
        return "unavailable";
      case "canHoverAlot":
        if (this.state.settings.sequenceBreaks.canHoverAlot && this.hasItem("boots")) { ctx.reasons?.add("canHoverAlot"); return "ool"; }
        return "unavailable";
      // TODO
      case "canQirnJump":
        // TODO Bunny check
        if (this.state.settings.sequenceBreaks.canQirnJump && this.hasItem("bomb")) { ctx.reasons?.add("canQirnJump"); return "ool"; }
        return "unavailable";
      case "canFakePowder":
        if (this.state.settings.sequenceBreaks.canFakePowder && this.hasItem("mushroom") && this.hasItem("somaria")) { ctx.reasons?.add("canFakePowder"); return "ool"; }
        return "unavailable";
      case "canTombRaider":
        if (this.state.settings.sequenceBreaks.canTombRaider && this.hasItem("hookshot") && (this.state.items.sword.amount >= 2 || this.hasItem("bomb"))) { ctx.reasons?.add("canTombRaider"); return "ool"; }
        return "unavailable";
      case "canSpeckyClip":
        if (this.state.settings.sequenceBreaks.canSpeckyClip && this.hasItem("hookshot") && this.hasItem("bomb")) { ctx.reasons?.add("canSpeckyClip"); return "ool"; }
        return "unavailable";
      case "canHeraPot":
        if (this.state.settings.sequenceBreaks.canHeraPot && this.hasItem("hookshot")) { ctx.reasons?.add("canHeraPot"); return "ool"; }
        return "unavailable";
      case "canMimicClip":
        if (this.state.settings.sequenceBreaks.canMimicClip) { ctx.reasons?.add("canMimicClip"); return "ool"; }
        return "unavailable";
      case "canMoldormBounce":
        if (this.state.settings.sequenceBreaks.canMoldormBounce && this.hasItem("bomb") && this.hasItem("sword")) { ctx.reasons?.add("canMoldormBounce"); return "ool"; }
        return "unavailable";
      case "canBombOrBonkCameraUnlock":
        if (this.state.settings.sequenceBreaks.canBombOrBonkCameraUnlock && this.hasItem("bomb") && this.hasItem("boots")) { ctx.reasons?.add("canBombOrBonkCameraUnlock"); return "ool"; }
        return "unavailable";
      case "canDarkRoomNavigateBlind":
      case "canTorchRoomNavigateBlind":
      case "canFairyReviveHover":
      case "canOWFairyRevive":
      case "canZoraSplashDelete":
      case "canMirrorWrap":
      case "canFairyBarrierRevive":
      case "canShockBlock":
      case "canHookClip":
      case "canBombJump":
      case "canBombSpooky":
      case "canFireSpooky":
      case "canPotionCameraUnlock":
      case "canBunnyCitrus":
      case "canTamSwam":
      case "canHMGMireClipBreach":
      case "canHMGMireClipLogic":
      case "canHMGHeraClipBreach":
      case "canHMGHeraClipLogic":
      case "canHMGUnlockHeraBreach":
      case "canHMGUnlockHeraLogic":
      case "canHMGUnlockSwampBreach":
      case "canHMGUnlockSwampLogic":
      case "never":
        return "unavailable";

      // Dashing needs Link: a bunny cannot use the boots. OWR's can_boots_clip_lw/dw express this as
      // "Moon Pearl in the other world"; the link state at the source region says the same thing.
      case "canBootsClip":
        if (ctx.linkState === "bunny") return "unavailable";
        return this.boolToStatus(this.state.settings.logicMode !== "noglitches" && this.hasItem("boots"));
      // OWR can_dash_clip / can_bomb_clip (HMG dungeon clips): not a bunny, boots (and bombs)
      case "canDashClip":
        if (ctx.linkState === "bunny") return "unavailable";
        return this.boolToStatus(this.state.settings.logicMode !== "noglitches" && this.hasItem("boots"));
      case "canBombClip":
        return minimumStatus(this.resolveSimple("canDashClip", ctx), this.resolveSimple("bomb", ctx));
      // OWR's HMG Swamp moat rule (UnderworldGlitchRules.py): swim the moat after reaching Swamp through
      // the Mire clip, which needs Old Man S&Q and Hera or GT leading to the Mire or Hera portal
      case "canHMGMirrorlessSwamp":
        return this.canHMGMirrorlessSwamp(ctx);

      // The player is in superbunny state right now (this is decided by the
      // OverworldTraverser; we only mirror the decision here). In noglitches
      // it's a sequence-break path (returns "ool"); in glitched modes it's
      // in logic.
      case "canMirrorSuperBunny":
        if (ctx.linkState !== "superbunny") return "unavailable";
        if (this.state.settings.logicMode === "noglitches") {
          ctx.reasons?.add("canMirrorSuperBunny");
          return "ool";
        }
        return "available";

      // Everything below here needs user settings for logic added
      case "canDungeonBunnyRevive":
      case "canFakeFlipper":
        return this.boolToStatus(this.state.settings.logicMode !== "noglitches");
      case "canWaterWalk":
        if (ctx.linkState === "bunny") return "unavailable";
        return this.boolToStatus(this.state.settings.logicMode !== "noglitches" && this.hasItem("boots"));
      case "canBunnyPocket":
        return this.boolToStatus(this.state.settings.logicMode !== "noglitches" && this.hasItem("boots") && (this.hasItem("mirror") || this.getBottleCount() > 0));
      case "canSpinSpeedClip":
        if (ctx.linkState === "bunny") return "unavailable";
        return this.boolToStatus(this.state.settings.logicMode !== "noglitches" && this.hasItem("boots") && (this.hasItem("sword") || this.hasItem("hookshot")));
      
      // This is a meta check to show HC main as out of logic
      case "canReachHCMain":
        if (this.state.dungeons["ct"].bossDefeated) return "unavailable";
        ctx.reasons?.add("canReachHCMain");
        return "ool";
      // Unconditional rule; only emitted behind a mode prefix (owg|true / hmg|true)
      case "true":
        return "available";
      default:
        // Covers all simple item checks - works because all items are counted now rather than boolean
        // Putting this here allows us to use more complex logic conditions above (i.e. flute)
        if (ctx.linkState === "superbunny" && !bunnyUsableItems.includes(condition)) return "unavailable";
        if (condition in items) return this.boolToStatus(this.hasItem(condition));

        // console.error(`Unknown simple logic condition: ${condition}`);
        return "available";
    }
  }

  private canHMGMirrorlessSwamp(ctx: EvaluationContext): LogicStatus {
    const { logicMode, entranceMode, worldState } = this.state.settings;
    if (logicMode !== "hybridglitches" && logicMode !== "nologic") return "unavailable";
    if (!["none", "dungeonssimple", "dungeonsfull"].includes(entranceMode)) return "unavailable";

    const oldManSQ = this.regions?.["Menu"]?.exits?.["Old Man S&Q"];
    const mireClip = minimumStatus(
      this.resolveComplex("canReach|Mire Torches Top", ctx),
      maximumStatus(this.resolveSimple("canDashClip", ctx), minimumStatus(this.resolveSimple("canBombClip", ctx), this.resolveSimple("canLightFires", ctx))),
    );
    // Which interior the Tower of Hera / Ganons Tower doors lead to (unlinked in dungeon ER: unknown)
    const portalBehind = (entrance: string): LogicStatus => {
      const to = this.state.entrances[entrance]?.to ?? (entranceMode === "none" ? entrance : null);
      if (to === "Misery Mire") return this.resolveComplex("canReach|Mire Torches Top", ctx);
      if (to === "Tower of Hera") {
        return minimumStatus(this.resolveComplex("canReach|Hera Startile Corner", ctx), this.resolveSimple("bigkey", { ...ctx, dungeonId: "toh" }));
      }
      return "unavailable";
    };
    const invertedDM = worldState === "inverted" || worldState === "inverted_1";
    const pearl = this.resolveSimple("moonpearl", ctx);
    const heraRule = minimumStatus(invertedDM ? pearl : "available", portalBehind("Tower of Hera"));
    const gtRule = minimumStatus(invertedDM ? "available" : pearl, portalBehind("Ganons Tower"));

    return minimumStatus(
      oldManSQ?.requirements ? this.evaluateWorldLogic(oldManSQ.requirements, ctx) : "unavailable",
      this.resolveSimple("flippers", ctx),
      maximumStatus(heraRule, gtRule),
      mireClip,
    );
  }

  private checkMedallion(dungeonId: string): LogicStatus {
    const entrance = this.state.entrances[dungeonId === "tr" ? "Turtle Rock" : "Misery Mire"];
    const requiredMedallion = entrance?.medallion;

    if (!requiredMedallion || requiredMedallion === "unknown") {
      const hasBombos = this.hasItem("bombos");
      const hasEther = this.hasItem("ether");
      const hasQuake = this.hasItem("quake");
      if (hasBombos && hasEther && hasQuake) return "available";
      if (hasBombos || hasEther || hasQuake) return "possible";
      return "unavailable";
    }

    return this.hasItem(requiredMedallion) ? "available" : "unavailable";
  }

  private resolveComplex(condition: string, ctx: EvaluationContext): LogicStatus {
    const conditionParts = condition.split("|");
    const type = conditionParts[0];
    let dungeon;

    switch (type) {
      case "canReach":
      case "canBreach": {
        if (ctx.canReachRegion) {
          const status = ctx.canReachRegion(conditionParts[1]);
          // Return status directly — unavailable, possible, ool, or available
          return status === "information" ? "available" : status;
        }
        return "available"; // If no function provided, assume reachable
      }

      case "canReachFrom": {
        const sourceRegionName = conditionParts.length >= 3 ? conditionParts[1] : ctx.regionName;
        const targetRegionName = conditionParts.length >= 3 ? conditionParts[2] : conditionParts[1];
        const canReachFromRegion = ctx.canReachFromRegion ?? this.options.canReachFrom;
        if (!sourceRegionName || !targetRegionName || !canReachFromRegion) {
          return "unavailable";
        }
        const status = canReachFromRegion(sourceRegionName, targetRegionName);
        return status === "information" ? "available" : status;
      }

      case "canKillBoss": {
        const bossName = conditionParts[1];
        const killableBosses = this.bossesKillStatus(ctx);
        // Fixed bosses in boss shuffle not handled yet
        if (this.state.settings.bossShuffle !== "none") {
          if (Object.values(killableBosses).every((v) => v)) {
            return "available";
          }
          if (Object.values(killableBosses).some((v) => v)) {
            return "possible";
          }
        }
        if (bossName in killableBosses) {
          return this.boolToStatus(killableBosses[bossName]);
        }
        return "unavailable";
      }


      // Custom big keys for hmg logic
      case "bigkey":
        if (!this.state.settings.wildBigKeys) {
          return "available";
        }
        dungeon = this.state.dungeons[conditionParts[1]];
        return (dungeon.bigKey ?? false) ? "available" : "unavailable";

      // Static key logic: keys|<dungeonId>|<count> of collected chest keys
      case "keys": {
        if (conditionParts.length < 3 || this.options.assumeAllStaticKeys || this.hasUnlimitedSmallKeys()) return "available";
        const dungeonId = conditionParts[1];
        const needed = parseInt(conditionParts[2]);
        const collected = this.collectedChestKeys(dungeonId);
        if (collected >= needed) return "available";
        if (collected + (this.options.staticKeys?.extraKeys[dungeonId] ?? 0) >= needed) {
          ctx.reasons?.add(`staticFindableKeys|${dungeonId}|${needed}`);
          return "possible";
        }
        return "unavailable";
      }

      // Static key logic placement condition: assume|bigKey|<dungeonId>|<locations> or
      // assume|smallKey|<dungeonId>|<locations>. The tracker never knows where items are, so these
      // only ever make something "possible", with the condition kept as the reason.
      case "assume": {
        if (this.options.assumeAllStaticKeys) return "available";
        // With unlimited small keys, where a small key was placed no longer matters
        if (conditionParts[1] === "smallKey" && this.hasUnlimitedSmallKeys()) return "available";
        // A small key behind its own door (OWR allow_small) is only usable when another key opens that
        // door first. In a dungeon whose only key is that one (Tower of Hera), the chest is then locked
        // for good, so the placement never helps reach anything.
        if (conditionParts[1] === "smallKey") {
          const totals = DungeonsData[conditionParts[2]]?.totalLocations;
          if (totals && totals.smallkeys + totals.keypots + totals.keydrops <= 1) return "unavailable";
        }
        ctx.reasons?.add(condition);
        return "possible";
      }

      case "medallion": {
        return this.checkMedallion(conditionParts[1]);
      }

      case "ool": {
        // ool|<inner> — evaluate the inner condition and cap at "ool"
        const innerCondition = conditionParts.slice(1).join("|");
        const innerStatus = this.evaluateRequirement(innerCondition, ctx);
        return minimumStatus("ool", innerStatus);
      }

      case "canExtendMagic": {
        let base;
        switch (this.state.items.magic.amount) {
          case 0:
            base = 8;
            break;
          case 1:
            base = 16;
            break;
          case 2:
            base = 32;
            break;
          default:
            base = 0;
        }
        base = base + base * this.getBottleCount();
        return base >= parseInt(conditionParts[1]) ? "available" : "unavailable";
      }
      case "hearts": {
        return "available";
      }
      // Another dungeon's keys used here (HMG clips: Mire keys open Swamp doors, the Mire/Hera big
      // keys open Swamp's and Hera's big chests). Named apart from bigkey/smallkey so dungeon
      // traversal doesn't treat these doors as this dungeon's own key doors.
      case "otherBigKey":
        if (!this.state.settings.wildBigKeys) return "available";
        return this.boolToStatus(this.state.dungeons[conditionParts[1]]?.bigKey ?? false);
      case "otherSmallKeys":
        if (this.hasUnlimitedSmallKeys()) return "available";
        return this.boolToStatus((this.state.dungeons[conditionParts[1]]?.smallKeys ?? 0) >= parseInt(conditionParts[2]));

      case "exception":
        return "unavailable";

      case "owg": {
        if (!['overworldglitches', 'hybridglitches', 'nologic'].includes(this.state.settings.logicMode)) return "unavailable";
        const innerCondition = conditionParts.slice(1).join("|");
        return this.evaluateRequirement(innerCondition, ctx);
      }

      case "hmg": {
        if (!['hybridglitches', 'nologic'].includes(this.state.settings.logicMode)) return "unavailable";
        const innerCondition = conditionParts.slice(1).join("|");
        return this.evaluateRequirement(innerCondition, ctx);
      }

      // TODO Check if we need these
      case "hasFoundEntrance":
      case "hasFoundMapEntry":
        return this.state.entrances[conditionParts[1]]?.to !== null ? "available" : "unavailable";

      default:
        console.error(`Unknown complex logic condition: ${condition}`);
        return "available";
    }
  }
}
