// Variable Archivo and Martian Mono from Google Fonts (OFL, see public/fonts). The width axis needs the variable files.
import { loadFont } from "@remotion/fonts";
import { staticFile } from "remotion";
import { MONO, SANS } from "./theme";

export const fontsReady = Promise.all([
  loadFont({ family: SANS, url: staticFile("fonts/Archivo-Variable.ttf"), weight: "100 900", stretch: "62.5% 125%" }),
  loadFont({ family: MONO, url: staticFile("fonts/MartianMono-Variable.ttf"), weight: "100 800", stretch: "75% 112.5%" }),
]);
