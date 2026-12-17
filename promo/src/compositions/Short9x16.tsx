// The 24-second vertical cut, 1080×1920 at 30 fps, for X mobile, LinkedIn, Reels and Shorts.
// Same scenes, laid out for a tall frame, each played at its own pace.
import { Track, type SceneSlot } from "../components/Track";
import { Bottleneck } from "../scenes/Bottleneck";
import { Cta } from "../scenes/Cta";
import { Flow } from "../scenes/Flow";
import { Placement } from "../scenes/Placement";
import { Reveal } from "../scenes/Reveal";

export const SHORT_FRAMES = 720;

const SCENES: SceneSlot[] = [
  { id: "bottleneck", from: 0, to: 135, C: Bottleneck, wipe: "up", pace: 0.75 },
  { id: "reveal", from: 135, to: 225, C: Reveal, wipe: "up", pace: 0.55 },
  { id: "placement", from: 225, to: 450, C: Placement, wipe: "left", pace: 0.84 },
  { id: "flow", from: 450, to: 615, C: Flow, wipe: "left", pace: 0.7 },
  { id: "cta", from: 615, to: SHORT_FRAMES, C: Cta, wipe: "up", pace: 0.55 },
];

export const Short9x16: React.FC = () => <Track scenes={SCENES} />;
