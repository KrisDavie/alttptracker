import { useDispatch, useSelector } from "react-redux";
import { setHoveredDungeon } from "@/store/trackerSlice";
import type { RootState } from "../../../../store/store";
import BossIcon from "../../../tracker/BossIcon";
import ChestCounter from "../../../tracker/ChestCounter";

function AgaOrCastleCountsSquare() {
  const dispatch = useDispatch();
  const wildSmallKeys = useSelector((state: RootState) => state.settings.wildSmallKeys);
  const alwaysShowHCCTCounts = useSelector((state: RootState) => state.settings.alwaysShowHCCTCounts);

  const showDungeonCounts = alwaysShowHCCTCounts || wildSmallKeys !== "inDungeon";

  if (!showDungeonCounts) {
    return (
      <div
        className="grid grid-cols-2 grid-rows-2 w-full h-full"
        style={{
          backgroundImage: "url(/items/splitbackground.png)",
          backgroundSize: "100% 100%",
          imageRendering: "pixelated",
        }}
      >
        <div className="col-start-1 row-start-1 w-full h-full">
          <BossIcon dungeon="ct" />
        </div>
        <div className="col-start-2 row-start-2 w-full h-full">
          <BossIcon dungeon="gt" />
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 w-full h-full">
      <div className="col-span-2 grid grid-cols-2" onMouseEnter={() => dispatch(setHoveredDungeon("hc"))} onMouseLeave={() => dispatch(setHoveredDungeon(null))}>
        <div className="w-full h-full text-white font-arialblack font-bold text-2xs flex items-end justify-end pb-1 pr-1">HC</div>
        <div className="w-full h-full">
          <ChestCounter dungeon="hc" small />
        </div>
      </div>
      <div className="col-span-2 grid grid-cols-2" onMouseEnter={() => dispatch(setHoveredDungeon("ct"))} onMouseLeave={() => dispatch(setHoveredDungeon(null))}>
        <div className="w-full h-full text-white font-arialblack font-bold text-2xs flex items-end justify-end pb-1 pr-1">CT</div>
        <div className="w-full h-full">
          <ChestCounter dungeon="ct" small />
        </div>
      </div>
    </div>
  );
}

export default AgaOrCastleCountsSquare;
