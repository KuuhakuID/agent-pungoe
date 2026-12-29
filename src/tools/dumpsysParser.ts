export type DumpsysBattery = {
  acPowered?: boolean;
  usbPowered?: boolean;
  wirelessPowered?: boolean;
  dockPowered?: boolean;
  status?: number;
  health?: number;
  present?: boolean;
  level?: number;
  scale?: number;
  voltageMv?: number;
  temperatureC?: number;
  technology?: string;
};

export type DumpsysMeminfo = {
  totalRamKb?: number;
  freeRamKb?: number;
  usedRamKb?: number;
  lostRamKb?: number;
  totalPssKb?: number;
  totalRssKb?: number;
  totalSwapPssKb?: number;
};

export type DumpsysTopActivity = {
  packageName: string;
  activity: string;
  userId?: number;
  taskId?: number;
  pid?: number;
};

export function parseDumpsysBattery(raw: string): DumpsysBattery {
  const battery: DumpsysBattery = {};
  for (const [, label, value] of raw.matchAll(/^[ \t]*([^:\r\n]+):[ \t]*([^\r\n]+?)[ \t]*\r?$/gm)) {
    const bool = value === "true" ? true : value === "false" ? false : undefined;
    const num =
      /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
    switch (label) {
      case "AC powered":
        if (bool !== undefined) battery.acPowered = bool;
        break;
      case "USB powered":
        if (bool !== undefined) battery.usbPowered = bool;
        break;
      case "Wireless powered":
        if (bool !== undefined) battery.wirelessPowered = bool;
        break;
      case "Dock powered":
        if (bool !== undefined) battery.dockPowered = bool;
        break;
      case "present":
        if (bool !== undefined) battery.present = bool;
        break;
      case "status":
        if (num !== undefined) battery.status = num;
        break;
      case "health":
        if (num !== undefined) battery.health = num;
        break;
      case "level":
        if (num !== undefined) battery.level = num;
        break;
      case "scale":
        if (num !== undefined) battery.scale = num;
        break;
      case "voltage":
        if (num !== undefined) battery.voltageMv = num;
        break;
      case "temperature":
        if (num !== undefined) battery.temperatureC = num / 10;
        break;
      case "technology":
        if (value.trim()) battery.technology = value.trim();
        break;
    }
  }
  return battery;
}

export function parseDumpsysThermalStatus(raw: string): number | undefined {
  const match = /^[ \t]*Thermal Status:[ \t]*([0-6])[ \t]*\r?$/m.exec(raw);
  return match ? Number(match[1]) : undefined;
}

export function parseDumpsysMeminfo(raw: string): DumpsysMeminfo {
  const memory: DumpsysMeminfo = {};
  for (const [, label, value] of raw.matchAll(
    /^[ \t]*(Total|Free|Used|Lost) RAM:[ \t]+([\d,]+)[ \t]*K(?:B)?\b/gm,
  )) {
    const kb = kilobytes(value);
    if (kb === undefined) continue;
    switch (label) {
      case "Total":
        memory.totalRamKb = kb;
        break;
      case "Free":
        memory.freeRamKb = kb;
        break;
      case "Used":
        memory.usedRamKb = kb;
        break;
      case "Lost":
        memory.lostRamKb = kb;
        break;
    }
  }
  for (const [, label, value] of raw.matchAll(
    /\bTOTAL (PSS|RSS|SWAP PSS):[ \t]+([\d,]+)(?=[ \t\r\n]|$)/g,
  )) {
    const kb = kilobytes(value);
    if (kb === undefined) continue;
    switch (label) {
      case "PSS":
        memory.totalPssKb = kb;
        break;
      case "RSS":
        memory.totalRssKb = kb;
        break;
      case "SWAP PSS":
        memory.totalSwapPssKb = kb;
        break;
    }
  }
  return memory;
}

function kilobytes(value: string): number | undefined {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) return undefined;
  const kb = Number(value.replace(/,/g, ""));
  return Number.isSafeInteger(kb) ? kb : undefined;
}

export function parseDumpsysTopActivity(raw: string): DumpsysTopActivity | undefined {
  const markers = [
    /^(?:topResumedActivity|mTopResumedActivity)\s*[:=]/,
    /^(?:mResumedActivity|ResumedActivity)\s*[:=]/,
    /^mCurrentFocus\s*[:=]/,
    /^mFocusedApp\s*[:=]/,
    /^ACTIVITY\s+/,
  ];
  let best: DumpsysTopActivity | undefined;
  let priority = markers.length;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const rank = markers.findIndex((marker) => marker.test(trimmed));
    if (rank < 0 || rank >= priority) continue;
    const component = /(?:^|\s)(?:u(\d+)\s+)?([\w.]+)\/(\.?[\w$]+(?:\.[\w$]+)*)(?=[\s}]|$)/.exec(
      trimmed,
    );
    if (!component) continue;
    const [, user, packageName, activity] = component;
    const task = /\st(\d+)(?=[\s}]|$)/.exec(trimmed)?.[1];
    const pid = /\bpid=(\d+)\b/.exec(trimmed)?.[1];
    best = { packageName, activity: activity.startsWith(".") ? packageName + activity : activity };
    if (user !== undefined) best.userId = Number(user);
    if (task !== undefined) best.taskId = Number(task);
    if (pid !== undefined) best.pid = Number(pid);
    if (rank === 0) break;
    priority = rank;
  }
  return best;
}
