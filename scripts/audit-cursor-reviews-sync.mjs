// scripts/audit-cursor-reviews-sync.mjs
// Keeps every original Next.js path check and every Express path check.
// A paired check passes when either path satisfies it, so neither side is dropped.
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const EXPECTED_FILE_GROUPS = [
  ["migrations/20261206_tiered_reviews_localhost.sql", "migrations/20261219183000_tiered_reviews.js"],
  ["server/services/reviewEngine.js", "modules/mod_reviews/reviewEngine.js"],
  ["server/routes/reviews.js", "modules/mod_reviews/reviews.js"],
  ["server/jobs/reviewScheduler.js", "modules/mod_reviews/reviewScheduler.js"],
  ["components/reviews/ReviewHeroCard.tsx", "public/reviews.html"],
  ["components/reviews/AnnualStoryCarousel.tsx", "public/reviews.html"],
  ["components/reviews/ReviewUpgradeGate.tsx", "public/reviews.html"],
  ["components/reviews/YearEndCalibrationModal.tsx", "public/reviews.html"],
  ["app/reviews/page.tsx", "public/reviews.html"],
];

const CONTENT_CHECKS = [
  {
    files: ["server/services/reviewEngine.js", "modules/mod_reviews/reviewEngine.js"],
    label: "Free-tier non-automatic gate",
    pattern: /canAutoRunReview/,
  },
  {
    files: ["server/services/reviewEngine.js", "modules/mod_reviews/reviewEngine.js"],
    label: "Continuous non-regression & traction-loss check",
    pattern: /regressionDetected|STEP_DOWN_LADDER/,
  },
  {
    files: ["server/services/reviewEngine.js", "modules/mod_reviews/reviewEngine.js"],
    label: "Internal affiliate domain exclusions",
    pattern: /@factsmoney\.com|@thefinancialrevolution\.net/,
  },
  {
    files: ["modules/mod_reviews/reviewEngine.js"],
    label: "Business review targets 40/30/10/10/10",
    pattern: /BUSINESS_TARGETS = \{ NEC: 40, VEL: 30, RES: 10, GRO: 10, LIF: 10 \}/,
  },
  {
    files: ["server/routes/reviews.js", "modules/mod_reviews/reviews.js"],
    label: "Calibration endpoint",
    pattern: /\/annual\/:year\/calibrate/,
  },
  {
    files: ["server/routes/reviews.js", "modules/mod_reviews/reviews.js"],
    label: "Localhost preview guard",
    pattern: /isLocalhostRequest|localhost/,
  },
  {
    files: ["server/jobs/reviewScheduler.js", "modules/mod_reviews/reviewScheduler.js"],
    label: "Localhost cron pause guard",
    pattern: /ENABLE_LOCALHOST_REVIEW_CRON|isLocalhostOnlyMode/,
  },
  {
    files: ["components/reviews/YearEndCalibrationModal.tsx", "public/reviews.html"],
    label: "Modal submits to /api/reviews/annual/:year/calibrate",
    pattern: /\/api\/reviews\/annual\/\$\{targetYear\}\/calibrate|\/api\/reviews\/annual\/' \+ targetYear \+ '\/calibrate/,
  },
  {
    files: ["app/reviews/page.tsx", "public/reviews.html"],
    label: "Modal trigger & saved calibration state on /reviews",
    pattern: /YearEndCalibrationModal|savedCalibration/,
  },
];

const UI_COPY_FILES = [
  "app/reviews/page.tsx",
  "components/reviews/ReviewHeroCard.tsx",
  "components/reviews/AnnualStoryCarousel.tsx",
  "components/reviews/ReviewUpgradeGate.tsx",
  "components/reviews/YearEndCalibrationModal.tsx",
  "public/reviews.html",
];

function readIfExists(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) return null;
  return fs.readFileSync(abs, "utf8");
}

function runAudit() {
  const missingFiles = [];
  const presentFiles = [];

  for (const group of EXPECTED_FILE_GROUPS) {
    const found = group.filter((file) => readIfExists(file) !== null);
    if (found.length) {
      presentFiles.push(found.join(" | "));
    } else {
      missingFiles.push(group.join(" | "));
    }
  }

  const failedChecks = [];
  const passedChecks = [];

  for (const check of CONTENT_CHECKS) {
    const matched = check.files.find((file) => {
      const content = readIfExists(file);
      return content !== null && check.pattern.test(content);
    });
    if (matched) {
      passedChecks.push(`${matched} — ${check.label}`);
    } else {
      failedChecks.push(`${check.files.join(" | ")} — missing pattern (${check.label})`);
    }
  }

  const aiViolations = [];
  for (const file of UI_COPY_FILES) {
    const content = readIfExists(file);
    if (!content) continue;
    const lines = content.split("\n");
    lines.forEach((line, idx) => {
      if (/\b(ai|artificial intelligence)\b/i.test(line) && !/coach/i.test(line)) {
        aiViolations.push(`${file}:${idx + 1} -> ${line.trim()}`);
      }
    });
  }

  console.log("=== FACTS Money Cursor Sync Audit (Localhost) ===");
  console.log(`Files present: ${presentFiles.length}/${EXPECTED_FILE_GROUPS.length}`);
  if (missingFiles.length) {
    console.log("\nMissing files:");
    missingFiles.forEach((f) => console.log(`  - ${f}`));
  }

  console.log(`\nRule checks passed: ${passedChecks.length}/${CONTENT_CHECKS.length}`);
  if (failedChecks.length) {
    console.log("\nFailed rule checks:");
    failedChecks.forEach((c) => console.log(`  - ${c}`));
  }

  console.log(`\nUser-facing AI term hits: ${aiViolations.length}`);
  if (aiViolations.length) {
    aiViolations.forEach((v) => console.log(`  - ${v}`));
  }

  const isSynced =
    missingFiles.length === 0 &&
    failedChecks.length === 0 &&
    aiViolations.length === 0;

  console.log(`\nOVERALL STATUS: ${isSynced ? "IN SYNC" : "DRIFT DETECTED"}`);
  process.exitCode = isSynced ? 0 : 1;
}

runAudit();
