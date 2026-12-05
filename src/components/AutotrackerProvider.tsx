import React, { useEffect, useState, useRef } from "react";
import { DUNGEON_ITEMS, getRangeFromAddress, MEMORY_RANGES, SPECIAL_HANDLE_INVENTORY_ITEMS, type DungeonInfo } from "@/data/sramLocations";
import { useDispatch, useSelector } from "react-redux";
import type { RootState } from "@/store/store";
import { GrpcWebFetchTransport } from "@protobuf-ts/grpcweb-transport";
import { setConnected, setConnectionStatus, setDeviceList, setRomName, setRomSprite } from "@/store/autotrackerSlice";
import { DeviceMemoryClient, DevicesClient } from "@/sni/sni.client";
import { AddressSpace, MemoryMapping } from "@/sni/sni";
import { locationsData } from "@/data/locationsData";
import { ALL_SRAM_LOCATIONS_MAP, INVENTORY_LOCATIONS, PENDANT_MASKS, CRYSTAL_MASKS, DUNGEON_PRIZE_MASKS } from "@/data/sramLocations";
import { getAllPossibleLocations } from "@/lib/logic/locationMapper";
import { updateMultipleLocations, type CheckStatus } from "@/store/checksSlice";
import { syncItemsFromAutotracker, updateMultipleItems } from "@/store/itemsSlice";
import { updateDungeonState, type DungeonState } from "@/store/dungeonsSlice";
import { addEvent } from "@/store/eventLogSlice";
import { autotrackedLocationState } from "@/lib/autotrackSync";
import { qusb2snesRequest, qusb2snesBinaryRequest, qusb2snesSend } from "@/lib/qusb2snes";
import { ROM_SPRITE_RANGES, romSpriteImages } from "@/lib/romSprite";

interface AutotrackerProviderProps {
  children: React.ReactNode;
}

export const AutotrackerProvider: React.FC<AutotrackerProviderProps> = ({ children }) => {
  const dispatch = useDispatch();
  const autotrackerState = useSelector((state: RootState) => state.autotracker);
  const autotrackingEnabled = useSelector((state: RootState) => state.settings.autotracking);
  const settings = useSelector((state: RootState) => state.settings);
  const { isConnected, connectionType, selectedDevice, romName, host, port } = autotrackerState;
  const [autoTrackingData, setAutoTrackingData] = useState<Record<string, Uint8Array>>({});
  const [qusb2Websocket, setQusb2Websocket] = useState<WebSocket | null>(null);
  // Bumped to trigger a gentle QUsb2snes reconnect a short delay after the socket closes.
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const checks = useSelector((state: RootState) => state.checks.locationsChecks);
  const checksRef = useRef(checks);

  const url = new URL(window.location.href);
  const isPassivePage = url.pathname === "/map" || url.pathname === "/event-log";

  // Keep the ref updated with the latest checks state
  useEffect(() => {
    checksRef.current = checks;
  }, [checks]);

  const items = useSelector((state: RootState) => state.items);
  const itemsRef = useRef(items);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const lastGoalCounterRef = useRef<number | null>(null);
  // Guards against overlapping poll cycles interleaving requests on the single ordered
  // QUsb2snes socket (misaligned responses would flip romName and cause a runaway re-poll).
  const pollingRef = useRef(false);
  // The ROM the player sprite was last read from (or a read was tried), so each ROM is read once
  const spriteRomNameRef = useRef<string | null>(null);

  // Own the QUsb2snes WebSocket lifecycle in isolation. This effect depends only on the
  // connection-defining values, so the socket isn't recreated on every poll/state change,
  // and it is always closed on cleanup — preventing StrictMode/re-run socket leaks that make
  // multiple clients contend for the device (which stalls reads, e.g. "stuck on rom name").
  useEffect(() => {
    if (!autotrackingEnabled || isPassivePage || connectionType !== "qusb2snes" || !host || !port) {
      return;
    }
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    const ws = new WebSocket(`ws://${host}:${port}`);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => setQusb2Websocket(ws);
    ws.onclose = () => {
      setQusb2Websocket((cur) => (cur === ws ? null : cur));
      dispatch(setConnected({ selectedDevice: null, isConnected: false }));
      dispatch(setConnectionStatus("disconnected"));
      // Gentle reconnect: retry once after a delay when the socket actually closes.
      // (Only on real close — never on read failures — to avoid reconnect storms.)
      reconnectTimer = setTimeout(() => setReconnectNonce((n) => n + 1), 2000);
    };
    ws.onerror = () => {
      dispatch(setConnected({ selectedDevice: null, isConnected: false }));
      dispatch(setConnectionStatus("connection error"));
    };
    return () => {
      // Detach handlers before closing so teardown doesn't dispatch during unmount/re-run.
      ws.onopen = ws.onclose = ws.onerror = null;
      clearTimeout(reconnectTimer);
      ws.close();
      setQusb2Websocket((cur) => (cur === ws ? null : cur));
    };
  }, [connectionType, host, port, autotrackingEnabled, isPassivePage, dispatch, reconnectNonce]);

  // Connecting and querying data
  useEffect(() => {
    // We gate autotracking on being on the tracker page, do not run on popout-only pages.
    if (!autotrackingEnabled || isPassivePage) {
      return;
    }

    if (!host || !port) {
      console.error("Host or port not set for autotracker connection");
      return;
    }

    // --- Transport-agnostic helpers ---
    async function fetchDevices(): Promise<string[]> {
      if (connectionType === "sni") {
        const transport = new GrpcWebFetchTransport({ baseUrl: `http://${host}:${port}` });
        const deviceClient = new DevicesClient(transport);
        const devicesResponse = await deviceClient.listDevices({ kinds: [] });
        return devicesResponse.response.devices.map((device) => device.uri);
      } else {
        if (!qusb2Websocket || qusb2Websocket.readyState !== WebSocket.OPEN) {
          throw new Error("WebSocket not connected for QUsb2snes");
        }
        const response = await qusb2snesRequest(qusb2Websocket, "DeviceList");
        const parsed = JSON.parse(response.data as string) as { Results: string[] };
        return parsed.Results ?? [];
      }
    }

    async function connectToDevice(devices: string[]): Promise<void> {
      if (devices.length === 0) return;
      const device = devices[0];
      dispatch(setDeviceList(devices));

      if (connectionType === "sni") {
        dispatch(setConnected({ selectedDevice: device, isConnected: true }));
      } else {
        // usb2snes finishes attaching asynchronously and will ignore/wedge on a read issued
        // too soon after Attach (especially a ROM read like the romname at 0x7fc0). Awaiting
        // an Info reply acts as a readiness barrier so the first GetAddress doesn't hang.
        qusb2snesSend(qusb2Websocket!, "Attach", [device]);
        await qusb2snesRequest(qusb2Websocket!, "Info");
        dispatch(setConnected({ selectedDevice: device, isConnected: true }));
      }
    }

    async function fetchMemoryRange(requestAddress: number, size: number): Promise<Uint8Array | undefined> {
      if (connectionType === "sni") {
        if (!selectedDevice) throw new Error("No device selected");
        const transport = new GrpcWebFetchTransport({ baseUrl: `http://${host}:${port}` });
        const memClient = new DeviceMemoryClient(transport);
        const memoryRangeResponse = await memClient.singleRead({
          uri: selectedDevice,
          request: {
            requestMemoryMapping: MemoryMapping.LoROM, // TODO: Detect this on connection (and when reloading rom)
            requestAddressSpace: AddressSpace.FxPakPro,
            requestAddress,
            size,
          },
        });
        return memoryRangeResponse.response.response?.data;
      } else {
        if (!qusb2Websocket || qusb2Websocket.readyState !== WebSocket.OPEN) {
          throw new Error("WebSocket not connected for QUsb2snes");
        }
        return await qusb2snesBinaryRequest(
          qusb2Websocket,
          "GetAddress",
          [requestAddress.toString(16), size.toString(16)],
          size,
        );
      }
    }

    // Read the player sprite from the ROM. A device that can't read ROM keeps the sprite as it was
    // instead of dropping the connection.
    async function readRomSprite(): Promise<void> {
      try {
        const sheet = await fetchMemoryRange(ROM_SPRITE_RANGES.sheet.start, ROM_SPRITE_RANGES.sheet.size);
        const palettes = await fetchMemoryRange(ROM_SPRITE_RANGES.palettes.start, ROM_SPRITE_RANGES.palettes.size);
        const images = sheet && palettes ? romSpriteImages(sheet, palettes) : null;
        if (images) dispatch(setRomSprite(images));
      } catch (error) {
        console.error("Error reading the sprite from the ROM:", error);
      }
    }

    // --- Shared polling loop ---
    const poll = async () => {
      // For QUsb2snes, wait until the WebSocket is actually open before doing anything
      if (connectionType === "qusb2snes" && (!qusb2Websocket || qusb2Websocket.readyState !== WebSocket.OPEN)) {
        return;
      }

      // Skip if a previous cycle is still running. Overlapping cycles interleave requests on
      // the single ordered QUsb2snes socket, misaligning responses and causing a poll storm.
      if (pollingRef.current) return;
      pollingRef.current = true;
      try {
        if (!isConnected) {
          try {
            const devices = await fetchDevices();
            if (devices.length === 0) {
              dispatch(setConnectionStatus("no devices found"));
              return;
            }
            await connectToDevice(devices);
          } catch (error) {
            console.error("Error during device discovery:", error);
            dispatch(setConnectionStatus("device discovery failed - ensure SNI/QUsb2snes is running and reachable"));
          }
        } else {
          const newData: Record<string, Uint8Array> = {};
          let fetchFailed = false;
          for (const [name, range] of Object.entries(MEMORY_RANGES)) {
            try {
              const data = await fetchMemoryRange(range.start, range.size);
              if (data) {
                if (name === "romname") {
                  const fetchedRomName = new TextDecoder().decode(data).replace(/\0/g, "");
                  if (romName !== fetchedRomName) {
                    dispatch(setRomName(fetchedRomName));
                  }
                  if (fetchedRomName && spriteRomNameRef.current !== fetchedRomName) {
                    spriteRomNameRef.current = fetchedRomName;
                    await readRomSprite();
                  }
                } else if (name === "gamemode") {
                  const gameMode = data[0];
                  if (![0x07, 0x09, 0x0b].includes(gameMode)) {
                    break; // Invalid game mode, skip processing
                  }
                } else {
                  newData[name] = data;
                }
              }
            } catch (error) {
              console.error(`Error fetching memory range ${range.start.toString(16)}-${(range.start + range.size - 1).toString(16)}:`, error);
              fetchFailed = true;
              break;
            }
          }
          if (fetchFailed) {
            spriteRomNameRef.current = null;
            dispatch(setConnected({ selectedDevice: null, isConnected: false }));
            dispatch(setConnectionStatus("connection lost"));
          } else {
            setAutoTrackingData(newData);
          }
        }
      } finally {
        pollingRef.current = false;
      }
    };

    const interval = setInterval(poll, isConnected ? 500 : 2000);
    poll();

    return () => clearInterval(interval);
  }, [isConnected, connectionType, selectedDevice, romName, host, port, dispatch, autotrackingEnabled, qusb2Websocket, isPassivePage]);

  // Actually process the data and mark things as checked etc.
  useEffect(() => {
    if (Object.keys(autoTrackingData).length === 0) return;

    const getByte = (addr: number) => {
      const rangeData = getRangeFromAddress(addr);
      if (!rangeData) return null;
      const { name, range } = rangeData;
      const data = autoTrackingData[name];
      return data ? data[addr - range.start] || 0 : null;
    };

    const getWord = (addr: number) => {
      const rangeData = getRangeFromAddress(addr);
      if (!rangeData) return null;
      const { name, range } = rangeData;
      const data = autoTrackingData[name];
      if (!data) return null;
      const offset = addr - range.start;
      return (data[offset] || 0) | ((data[offset + 1] || 0) << 8);
    };

    const updates: Record<string, CheckStatus> = {};
    const itemUpdates: Record<string, number> = {};
    const dungeonUpdates: Record<string, Partial<DungeonState>> = {};


    // // TODO: Add full processing here
    const FORK = romName?.slice(0, 2)
    const VERSION = Number(romName?.slice(2, 5))


    // With these on, the game wins over manual changes (see dungeonsSlice updateDungeonState)
    const syncItems = settings.autotrackSyncItems;
    const syncKeys = settings.autotrackSyncKeys;

    // Item locations — use ALL possible locations for autotracking
    // (we want to track anything the player picks up, even if settings don't show it)
    Object.keys(locationsData).forEach((entryKey) => {
      getAllPossibleLocations(entryKey).forEach((locInfo) => {
        const itemLoc = locInfo.name;
        const locationState = checksRef.current[itemLoc];
        if (!locationState) return;

        const sramLoc = ALL_SRAM_LOCATIONS_MAP[itemLoc];
        const val = sramLoc ? getWord(sramLoc.wramAddress) : null;
        if (val === null) return;

        const update = autotrackedLocationState(locationState, (val & sramLoc!.mask) !== 0, syncItems);
        if (update) updates[itemLoc] = update;
      });
    });

    // Inventory items
    INVENTORY_LOCATIONS.forEach((sramLoc) => {
      const itemName = sramLoc.name.replace("Inventory - ", "");
      const currentItem = itemsRef.current[itemName];
      const currentAmount = currentItem?.amount ?? 0;
      const val = getByte(sramLoc.wramAddress);
      if (val === null) return;

      let newValue = sramLoc.mask === 0 ? val : (val & sramLoc.mask) !== 0 ? 1 : 0;
      if (itemName.startsWith("bottle")) newValue = Math.max(0, newValue - 1);

      // Always forward the SRAM value while the item is manually-changed, so the
      // slice can clear the manual flag once SRAM catches up to the tracker value.
      if (newValue !== currentAmount || currentItem?.manuallyChanged) {
        itemUpdates[itemName] = newValue;
      }
    });

    // Special items
    SPECIAL_HANDLE_INVENTORY_ITEMS.forEach((sramLoc) => {
      const itemName = sramLoc.name.replace("Inventory - ", "");
      const val = getByte(sramLoc.wramAddress);
      if (val === null) return;

      switch (itemName) {
        case "bow": {
          const bits = val & 0xc0;
          if (bits !== 0) itemUpdates["bow"] = bits === 0x40 ? 2 : bits === 0x80 ? 3 : 4;
          else if (syncItems) itemUpdates["bow"] = 0;
          break;
        }
        case "boomerang": {
          const bits = val & 0xc0;
          if (bits !== 0) itemUpdates["boomerang"] = bits === 0x80 ? 1 : bits === 0x40 ? 2 : 3;
          else if (syncItems) itemUpdates["boomerang"] = 0;
          break;
        }
        case "bombs": itemUpdates["bomb"] = val > 0 ? 1 : 0; break;
        case "bombcapacity": itemUpdates["bombcapacity"] = val; break;
        case "mushroom": {
          // 0x08 = mushroom handed to the witch (turned in), 0x20 = mushroom in inventory.
          const bits = val & 0x28;
          itemUpdates["mushroom"] = bits & 0x20 ? 1 : bits & 0x08 ? 2 : 0;
          break;
        }
        case "powder":
        case "shovel": itemUpdates[itemName] = (val & sramLoc.mask) !== 0 ? 1 : 0; break;
        case "flute": {
          const fluteState = val & 0x03;
          itemUpdates["flute"] = fluteState === 1 || fluteState === 3 ? 2 : fluteState === 2 ? 1 : 0;
          break;
        }
      }
    });

    // Dungeon items and info
    DUNGEON_ITEMS.forEach(({ dungeon, datas }) => {
      const newState: Partial<DungeonState> = {};
      Object.entries(datas).forEach(([key, item]) => {
        const val = getByte(item.wramAddress);
        if (val === null) return;
        const isSet = (val & item.mask) !== 0;

        switch (key as DungeonInfo) {
          case "smallKeys": newState.smallKeys = val; break;
          case "bigKey":    newState.bigKey = isSet; break;
          case "compass":   newState.compass = isSet; break;
          case "map":       newState.map = isSet; break;
          case "prize":     newState.prizeCollected = isSet; break;
          case "boss":      newState.bossDefeated = isSet; break;
        }
      });

      // Dumb prize code (since we don't have a clean way to detect the prize type
      // TODO: Disable when prize shuffle is enabled
      // TODO: Check for NO_ROM_READS emulators
      // TODO: OR support. Also check if 5/6 is visible and use that info properly
      const PENDANT_SWAP_BUG_PRESENT = (
        // VT and ER enabled
        (FORK === "VT" && ((getByte(MEMORY_RANGES['flags_data'].start + 0x211) ?? 0) & 0x02) != 0) ||
        (FORK === "DR" && VERSION < 142 )
      )
      if (DUNGEON_PRIZE_MASKS[dungeon] !== undefined) {
        // 1. Find the type of the prize
        const prizeType = getByte(MEMORY_RANGES['flags_data'].subranges!["prize_data"].start + DUNGEON_PRIZE_MASKS[dungeon]) == 0x40 ? "crystal" : "pendant";
        const prizeMap = prizeType === "crystal" ? CRYSTAL_MASKS : PENDANT_MASKS;
        // 2. Find the prize value for this dungeon
        let prizeValue = getByte(MEMORY_RANGES['prize_numbers'].start + DUNGEON_PRIZE_MASKS[dungeon]) ?? 0;
        // 2.5 Fix this stupid ROM bug
        if (PENDANT_SWAP_BUG_PRESENT && prizeType === "pendant" && (prizeValue === 0x01 || prizeValue === 0x02)) {
          prizeValue = prizeValue === 0x01 ? 0x02 : 0x01; // Swap the pendant values if the bug is present and it's a pendant
        }
        // 3. Determine the actual prize based on the value and type
        const prize = prizeMap[prizeValue as keyof typeof prizeMap] ?? "unknown";
        // 4. Does the SRAM have that type:value pair marked as obtained? If so, update state
        const prizeBits = getWord(prizeType === "crystal" ? MEMORY_RANGES['main'].start + 0x37a : MEMORY_RANGES['main'].start + 0x374);
        const prizeObtained = prizeBits !== null && (prizeBits & prizeValue) !== 0;
        if (prizeObtained) {
          newState.prize = prize === "redCrystal" ? "crystal" : prize;
        }
      }
      dungeonUpdates[dungeon] = newState;
    });

    // Detect Aga1
    const ctBossDefeated = getByte(0xf5f3c5);
    if (ctBossDefeated !== null && ctBossDefeated >= 0x03) {
      if (!dungeonUpdates['ct']) dungeonUpdates['ct'] = {};
      dungeonUpdates['ct'].bossDefeated = true;
    }

    // Only fix double small keys when enemy drops and pottery don't already add small keys, since those can cause >1 small keys in a dungeon legitimately
    // This fix doesn't account for GT. In GT, there is more than 1 small key and so we can't easily detect this issue
    // VT currently has an issue where torch or freestanding small keys are counted twice in memory
    // This only happens when it's found in it's vanilla dungeon, but it shouldn't go above this regardless, so we can just cap it at 1 small key for those dungeons when certain settings are enabled
    const fixDoubleSmallKeys = FORK === "VT" && settings.enemyDrop === "none" && !["keys",  "cavekeys" , "dungeon" , "lottery"].includes(settings.pottery) // && settings.doors === "none";

    if (fixDoubleSmallKeys) {
      for (const dungeon of ['dp', 'toh']) {
        if (dungeonUpdates[dungeon] && dungeonUpdates[dungeon].smallKeys && dungeonUpdates[dungeon].smallKeys > 1) {
          dungeonUpdates[dungeon].smallKeys = 1;
        }
      }
    }

    // Counter is shared by any mode that uses a "goal item"
    const goalCounter = getWord(0xf5f418);
    const pieceGoal = settings.goal === "triforce_hunt" || settings.goal === "ganonhunt";
    if (goalCounter !== null && pieceGoal) {
      const previous = lastGoalCounterRef.current;
      if (settings.eventLogMode !== "off" && settings.logTriforcePieces && previous !== null && goalCounter > previous) {
        for (let i = 0; i < goalCounter - previous; i++) {
          dispatch(addEvent({ title: "Triforce Piece", image: "/dungeons/triforce_hunt.png" }));
        }
      }
      lastGoalCounterRef.current = goalCounter;
    } else {
      lastGoalCounterRef.current = null;
    }

    if (Object.keys(updates).length > 0) dispatch(updateMultipleLocations(updates));
    if (Object.keys(itemUpdates).length > 0) dispatch(syncItems ? syncItemsFromAutotracker(itemUpdates) : updateMultipleItems(itemUpdates));
    Object.entries(dungeonUpdates).forEach(([dungeon, newState]) => {
      if (Object.keys(newState).length > 0) dispatch(updateDungeonState({ dungeon, newState, sync: { items: syncItems, keys: syncKeys } }));
    });
  }, [autoTrackingData, romName, dispatch, settings]);

  return <>{children}</>;
};
