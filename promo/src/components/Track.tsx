// Lays scenes end to end. A scene mounts OVERLAP frames before its boundary and wipes in over the last one,
// so a scene's local frame 0 is the first frame of its wipe. `pace` scales the scene's own timings.
import { AbsoluteFill, Sequence } from "remotion";
import { PaceContext } from "../anim";
import { C } from "../theme";
import { Wipe } from "./Wipe";

export const OVERLAP = 12;

export type SceneSlot = { id: string; from: number; to: number; C: React.FC; wipe: "up" | "left"; pace?: number };

export const Track: React.FC<{ scenes: SceneSlot[] }> = ({ scenes }) => (
  <AbsoluteFill style={{ background: C.panel }}>
    {scenes.map(({ id, from, to, C: Scene, wipe, pace = 1 }, i) => {
      const start = i === 0 ? 0 : from - OVERLAP;
      return (
        <Sequence key={id} name={id} from={start} durationInFrames={to - start} premountFor={30}>
          <PaceContext.Provider value={pace}>
            <Wipe direction={wipe} duration={i === 0 ? 0 : OVERLAP}>
              <Scene />
            </Wipe>
          </PaceContext.Provider>
        </Sequence>
      );
    })}
  </AbsoluteFill>
);
