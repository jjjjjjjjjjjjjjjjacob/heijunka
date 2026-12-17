// The 36-second flagship cut, 1920×1080 at 30 fps, for X, Hacker News, the README, YouTube and Product Hunt.
import { Track, type SceneSlot } from "../components/Track";
import { Bottleneck } from "../scenes/Bottleneck";
import { Cta } from "../scenes/Cta";
import { Flow } from "../scenes/Flow";
import { Placement } from "../scenes/Placement";
import { Reveal } from "../scenes/Reveal";

export const LAUNCH_FRAMES = 1080;

const SCENES: SceneSlot[] = [
  { id: "bottleneck", from: 0, to: 180, C: Bottleneck, wipe: "up" },
  { id: "reveal", from: 180, to: 360, C: Reveal, wipe: "up" },
  { id: "placement", from: 360, to: 630, C: Placement, wipe: "left" },
  { id: "flow", from: 630, to: 870, C: Flow, wipe: "left" },
  { id: "cta", from: 870, to: LAUNCH_FRAMES, C: Cta, wipe: "up" },
];

export const Launch16x9: React.FC = () => <Track scenes={SCENES} />;
