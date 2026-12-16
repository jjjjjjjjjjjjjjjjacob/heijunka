// The iMessage bridge agent: the program that launchd runs (ai.heijunka.bridge.imessage).
//
// Why a separate binary: macOS TCC gives Full Disk Access to the responsible process, which is
// the program launchd starts. An unsigned `bun build --compile` binary gets an ad-hoc signature,
// and its identity (the code hash) changes on every rebuild. If launchd ran the main heijunka
// binary, each heijunka update would drop the grant. This binary is built from this file into
// <state>/bin/heijunka-imessage and is rebuilt only when the code it bundles changes, so the
// owner grants Full Disk Access once.
//
// It runs the bridge in-process: one tick every bridge.imessage.poll_ms. Agent runs that a tick
// wakes are child processes; they use HEIJUNKA_BIN (set in the plist), not this binary.

import { runLoop } from "../bridge.ts";

await runLoop({ env: process.env });
