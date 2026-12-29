// Devin CLI の hook の一覧。名前は Devin の分の中の名前なので devin- を付けない
// (claude-config の bin/devin-<名前> と devin/hooks/guard.py を移したもの)。
import type { Handler } from "../../../core/io.ts";
import { doneGuard } from "./done-guard.ts";
import { guard } from "./guard.ts";
import { herdr } from "./herdr.ts";
import { memoryInject } from "./memory-inject.ts";
import { sessionMarker } from "./session-marker.ts";

export const HOOKS: Readonly<Record<string, Handler>> = {
  "session-marker": sessionMarker,
  "memory-inject": memoryInject,
  "done-guard": doneGuard,
  herdr,
  guard,
};
