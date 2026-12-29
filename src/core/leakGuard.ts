import { redactSecrets } from "../platform/secretRedaction";

export type LeakFinding = {
  line: number;
  kind: "secret" | "pem" | "seed-file" | "home-path";
  message: string;
};

const MESSAGES: Record<LeakFinding["kind"], string> = {
  secret: "Possible credential or token in an added line.",
  pem: "PEM material in an added line.",
  "seed-file": "OpenCode seed file reference in an added line.",
  "home-path": "Private local home path in an added line.",
};

export function scanDiffForLeaks(diffText: string): LeakFinding[] {
  const findings: LeakFinding[] = [];
  let openPem: string | undefined;
  for (const [index, line] of diffText.split(/\r?\n/).entries()) {
    if (!line.startsWith("+") || line.startsWith("+++")) {
      openPem = undefined;
      continue;
    }
    const added = line.slice(1);
    const report = (kind: LeakFinding["kind"]) =>
      findings.push({ line: index + 1, kind, message: MESSAGES[kind] });
    let reportPem = false;
    for (const [, marker, type] of added.matchAll(
      /-----(BEGIN|END) ([A-Z0-9]+(?: [A-Z0-9]+)*)-----/g,
    )) {
      if (marker === "BEGIN" || openPem !== type) reportPem = true;
      openPem = marker === "BEGIN" ? type : undefined;
    }
    if (reportPem) report("pem");
    // Also catch common credential formats outside the shared redactor's coverage.
    if (
      redactSecrets(added) !== added ||
      /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|(?:glpat-|xox[baprs]-)[\w-]{12,})\b/.test(added)
    )
      report("secret");
    if (/(?:^|[^\w.-])opencode-seed\.json(?![\w.-])/i.test(added)) report("seed-file");
    if (
      /(?:^|[\s'"`=(,:[{<]|file:\/\/)\/(?:Users|home)\/|\b[A-Z]:[\\/]{1,2}Users[\\/]{1,2}/i.test(
        added,
      )
    )
      report("home-path");
  }
  return findings;
}
