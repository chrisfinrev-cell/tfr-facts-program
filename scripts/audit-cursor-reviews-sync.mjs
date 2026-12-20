// scripts/audit-cursor-reviews-sync.mjs
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const EXPECTED_FILES = [
  "migrations/20261206_tiered_reviews_localhost.sql",
  "server/services/reviewEngine.js",
  "server/routes/reviews.js",
  "server/jobs/reviewScheduler.js",
  "components/reviews/ReviewHeroCard.tsx",
  "components/reviews/AnnualStoryCarousel.tsx",
  "components/reviews/ReviewUpgradeGate.tsx",
  "components/reviews/YearEndCalibrationModal.tsx",
  "app/reviews/page.tsx",
];

const CONTENT_CHECKS = [
  {
    file: "server/services/reviewEngine.js",
    label: "Free-tier non-automatic gate",
    pattern: /canAutoRunReview/,
  },
  {
    file: "server/services/reviewEngine.js",
    label: "Continuous non-regression & traction-loss check",
    pattern: /regressionDetected|STEP_DOWN_LADDER/,
  },
  {
    file: "server/services/reviewEngine.js",
    label: "Internal affiliate domain exclusions",
    pattern: /@factsmoney\.com|@thefinancialrevolution\.net/,
  },
  {
    file: "server/routes/reviews.js",
    label: "Calibration endpoint",
    pattern: /\/annual\/:year\/calibrate/,
  },
  {
    file: "server/routes/reviews.js",
    label: "Localhost preview guard",
    pattern: /isLocalhostRequest|localhost/,
  },
  {
    file: "server/jobs/reviewScheduler.js",
    label: "Localhost cron pause guard",
    pattern: /ENABLE_LOCALHOST_REVIEW_CRON|isLocalhostOnlyMode/,
  },
  {
    file: "components/reviews/YearEndCalibrationModal.tsx",
    label: "Modal submits to /api/reviews/annual/:year/calibrate",
    pattern: /\/api\/reviews\/annual\/\$\{targetYear\}\/calibrate/,
  },
  {
    file: "app/reviews/page.tsx",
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
];

function readIfExists(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) return null;
  return fs.readFileSync(abs, "utf8");
}

function runAudit() {
  const missingFiles = [];
  const presentFiles = [];

  for (const file of EXPECTED_FILES) {
    if (readIfExists(file) === null) {
      missingFiles.push(file);
    } else {
      presentFiles.push(file);
    }
  }

  const failedChecks = [];
  const passedChecks = [];

  for (const check of CONTENT_CHECKS) {
    const content = readIfExists(check.file);
    if (content === null) {
      failedChecks.push(`${check.file} — missing file (${check.label})`);
      continue;
    }
    if (check.pattern.test(content)) {
      passedChecks.push(`${check.file} — ${check.label}`);
    } else {
      failedChecks.push(`${check.file} — missing pattern (${check.label})`);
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
  console.log(`Files present: ${presentFiles.length}/${EXPECTED_FILES.length}`);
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
