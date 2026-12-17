import { Composition, Folder } from "remotion";
import { Launch16x9, LAUNCH_FRAMES } from "./compositions/Launch16x9";
import { Short9x16, SHORT_FRAMES } from "./compositions/Short9x16";
import "./fonts";

export const RemotionRoot: React.FC = () => (
  <Folder name="heijunka-launch">
    <Composition id="HeijunkaLaunch16x9" component={Launch16x9} durationInFrames={LAUNCH_FRAMES} fps={30} width={1920} height={1080} />
    <Composition id="HeijunkaShort9x16" component={Short9x16} durationInFrames={SHORT_FRAMES} fps={30} width={1080} height={1920} />
  </Folder>
);
