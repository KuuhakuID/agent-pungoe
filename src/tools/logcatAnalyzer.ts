export type CrashGroup = {
  kind: "crash" | "anr";
  process?: string;
  exception?: string;
  reason?: string;
  topFrames: string[];
  signature: string;
  count: number;
};

export type CrashSummary = { totalCrashes: number; uniqueCrashes: number; groups: CrashGroup[] };

type CrashBlock = Omit<CrashGroup, "signature" | "count"> & { thread?: string };
type LogLine = { message: string; tag?: string; pid?: string };

const TOP_FRAMES = 4;
const MAX_FIELD = 240;
const DEFAULT_GROUPS = 10;

export function analyzeLogcatCrashes(rawText: string, maxGroups = DEFAULT_GROUPS): CrashSummary {
  const blocks: CrashBlock[] = [];
  const active = new Map<string, CrashBlock>();
  let longHeader: Omit<LogLine, "message"> | undefined;

  const startBlock = (key: string, block: CrashBlock) => {
    active.set(key, block);
    blocks.push(block);
    return block;
  };

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("---------")) {
      longHeader = undefined;
      continue;
    }
    const header = /^\[\s+.+?\s+(\d+):\s*\d+\s+[VDIWEFAS]\/(\S+)\s*\]$/.exec(line);
    if (header) {
      longHeader = { pid: header[1], tag: header[2] };
      continue;
    }
    const { tag, pid = "", message } = decodeLine(line, longHeader);
    const anrKey = `anr:${pid}`;
    const anr = /^(?:ANR in|ANR:)\s+([\w.:$-]+)/.exec(message);
    if (anr) {
      startBlock(anrKey, { kind: "anr", process: anr[1].slice(0, MAX_FIELD), topFrames: [] });
      continue;
    }
    if (!tag || tag === "ActivityManager" || tag === "ActivityTaskManager") {
      const block = active.get(anrKey);
      const reason = /^Reason:\s*(.+)/.exec(message)?.[1];
      if (block && reason && !block.reason) block.reason = reason.slice(0, MAX_FIELD);
    }

    if (tag && tag !== "AndroidRuntime") continue;
    let block = active.get(pid);
    const fatal = /^FATAL EXCEPTION(?: IN SYSTEM PROCESS)?(?::\s*(.*))?$/.exec(message);
    if (fatal) {
      startBlock(pid, { kind: "crash", thread: fatal[1]?.slice(0, MAX_FIELD), topFrames: [] });
      continue;
    }
    const process = /^Process:\s*([^,\s]+)/.exec(message)?.[1];
    if (process) {
      if (!block || block.process || block.exception) {
        if (!tag) continue;
        block = startBlock(pid, { kind: "crash", topFrames: [] });
      }
      block.process = process.slice(0, MAX_FIELD);
      continue;
    }
    const exception =
      /^(?:Caused by:\s*)?((?:[\w$]+\.)*[\w$]*(?:Exception|Error|Throwable)(?::.*)?)$/.exec(
        message,
      )?.[1];
    if (exception) {
      if (!block || (block.exception && !message.startsWith("Caused by:"))) {
        if (!tag) continue;
        block = startBlock(pid, { kind: "crash", topFrames: [] });
      }
      block.exception ??= exception.slice(0, MAX_FIELD);
      continue;
    }
    const frame = /^at\s+(.+)/.exec(message)?.[1];
    if (block && frame && block.topFrames.length < TOP_FRAMES) {
      block.topFrames.push(frame.slice(0, MAX_FIELD));
    }
  }

  const grouped = new Map<string, CrashGroup>();
  for (const { kind, process, exception, reason, topFrames, thread } of blocks) {
    const signature = JSON.stringify([
      kind,
      process ?? "",
      kind === "anr"
        ? (reason ?? "")
        : topFrames.length
          ? (exception?.split(":", 1)[0] ?? "")
          : (exception ?? thread ?? ""),
      topFrames.map((frame) => frame.replace(/:\d+(?=\)$)/, "")),
    ]);
    const group = grouped.get(signature);
    if (group) group.count++;
    else
      grouped.set(signature, { kind, process, exception, reason, topFrames, signature, count: 1 });
  }

  const limit = Number.isFinite(maxGroups) ? Math.max(0, Math.floor(maxGroups)) : DEFAULT_GROUPS;
  return {
    totalCrashes: blocks.length,
    uniqueCrashes: grouped.size,
    groups: [...grouped.values()].sort((a, b) => b.count - a.count).slice(0, limit),
  };
}

function decodeLine(line: string, longHeader?: Omit<LogLine, "message">): LogLine {
  const threadtime = /^\S+\s+(?:\S+\s+)?(\d+)\s+\d+\s+[VDIWEFAS]\s+([^:]+):\s*(.*)$/.exec(line);
  if (threadtime) return { pid: threadtime[1], tag: threadtime[2].trim(), message: threadtime[3] };
  const brief = /^(?:\d\d-\d\d\s+\S+\s+)?[VDIWEFAS]\/([^(:]+)(?:\(\s*(\d+)\))?\s*:\s*(.*)$/.exec(
    line,
  );
  if (brief) return { tag: brief[1].trim(), pid: brief[2], message: brief[3] };
  const tagged = /^(AndroidRuntime|ActivityManager|ActivityTaskManager):\s*(.*)$/.exec(line);
  if (tagged) return { tag: tagged[1], message: tagged[2] };
  return { ...longHeader, message: line };
}

export function formatCrashSummary(result: CrashSummary): string {
  if (!result.totalCrashes) return "No crashes or ANRs found.";
  const { totalCrashes, uniqueCrashes, groups } = result;
  const omitted = uniqueCrashes - groups.length;
  return [
    `${totalCrashes} crash or ANR ${totalCrashes === 1 ? "occurrence" : "occurrences"} in ${uniqueCrashes} ${uniqueCrashes === 1 ? "group" : "groups"}.`,
    ...groups.flatMap((group) => [
      `${group.count}x ${group.kind === "anr" ? "ANR" : "Crash"} (${group.process ?? "unknown process"})${group.exception || group.reason ? `: ${group.exception ?? group.reason}` : ""}`,
      ...group.topFrames.map((frame) => `  at ${frame}`),
    ]),
    ...(omitted > 0 ? [`${omitted} ${omitted === 1 ? "group" : "groups"} omitted.`] : []),
  ].join("\n");
}
