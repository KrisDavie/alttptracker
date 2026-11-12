import { describe, it, expect } from "vitest";
import { locationsData, locationForWorldState } from "@/data/locationsData";

/** In Inverted, Agahnim's Tower sits on Dark Death Mountain and Ganon's Tower on the Hyrule Castle ledge. */
describe("locationForWorldState", () => {
  const at = (name: string, worldState: string) => {
    const { x, y, world } = locationForWorldState(name, locationsData[name], worldState);
    return { x, y, world };
  };
  const original = (name: string) => ({ x: locationsData[name].x, y: locationsData[name].y, world: locationsData[name].world });

  it.each(["inverted", "inverted_1"])("swaps the towers in %s", (worldState) => {
    expect(at("Castle Tower", worldState)).toEqual(original("Ganons Tower"));
    expect(at("Agahnims Tower", worldState)).toEqual(original("Ganons Tower"));
    expect(at("Ganons Tower", worldState)).toEqual(original("Agahnims Tower"));
  });

  it.each(["open", "standard", "standverted"])("keeps the towers in place in %s", (worldState) => {
    for (const name of ["Castle Tower", "Agahnims Tower", "Ganons Tower"]) expect(at(name, worldState)).toEqual(original(name));
  });

  it("leaves other locations alone", () => {
    expect(at("Hyrule Castle", "inverted")).toEqual(original("Hyrule Castle"));
  });
});
