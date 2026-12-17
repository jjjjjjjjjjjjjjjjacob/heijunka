"use client";

// Server pages import the 3D views from here, so three.js loads in its own chunk after the page paints.

import dynamic from "next/dynamic";
import { StagePlaceholder } from "./three-kit";

export const FleetTopology3D = dynamic(() => import("./fleet-topology-3d").then((m) => m.FleetTopology3D), {
  ssr: false,
  loading: () => (
    <div className="border border-rule">
      <StagePlaceholder className="h-[422px] md:h-[442px]" label="Loading 3D Space" />
    </div>
  ),
});
