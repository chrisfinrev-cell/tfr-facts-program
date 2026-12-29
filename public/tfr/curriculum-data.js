/**
 * TFR + FACTS Money structured curriculum
 * Tracks, modules, lessons, workbook checklists, knowledge checks, case studies.
 * Consumed by curriculum.html; also attached to window.TFR_CURRICULUM / module.exports.
 */
(function (root) {
  'use strict';

  var EDU_NOTICE =
    'Educational literacy only — not financial, investment, tax, legal, lending, insurance, or credit-repair advice. ' +
    'FACTS / The Financial Revolution do not hold user funds. Consult a licensed professional before acting.';

  function q(prompt, choices, answerIndex, explanation) {
    return { prompt: prompt, choices: choices, answerIndex: answerIndex, explanation: explanation };
  }

  var CURRICULUM = {
    notice: EDU_NOTICE,
    tracks: [
      {
        id: 'facts-money',
        title: 'FACTS Money',
        eyebrow: 'Cash-flow & allocation mastery',
        icon: '₣',
        summary:
          'Build cash-flow visibility, run the six-bucket architecture, stay consistent across tiers, and close each month with audits you can print and repeat.',
        modules: [
          {
            id: 'fm-m1',
            number: 1,
            title: 'Cash-Flow Visibility & Single-Column Ledger Discipline',
            objective:
              'See every dollar in one honest column, close the month on a fixed cadence, and keep raw history separate from allocation decisions.',
            lessons: [
              {
                id: 'fm-1-1',
                title: 'The Single-Column Ledger Standard',
                objective: 'Capture income and outflow in one chronological column so nothing hides in scattered notes.',
                body:
                  '<p>Cash-flow mastery starts with a <strong>single source of truth</strong>. A single-column ledger lists every inflow and outflow in date order with amount, payee/source, and a short note — no parallel notebooks, screenshots, or “I’ll enter it later” piles.</p>' +
                  '<p>The ledger is history, not judgment. You do not decide buckets while recording. You record first so the numbers can be trusted later when you allocate.</p>' +
                  '<h3>Operating rule</h3><p>If it moved money, it gets a line the same day (or within 24 hours). Missing lines break every later audit.</p>',
                exercise: {
                  title: '14-Day Single-Column Log',
                  prompt: 'For the next 14 days, log every inflow and outflow in one column only.',
                  steps: [
                    'Create one sheet (paper or digital) with columns: Date | Amount (+/−) | Source/Payee | Note.',
                    'Log every paycheck, transfer, purchase, fee, and cash spend within 24 hours.',
                    'Do not assign FACTS buckets during this exercise — only capture history.',
                    'At day 14, count missing days and list the three most common forget triggers.'
                  ]
                }
              },
              {
                id: 'fm-1-2',
                title: 'Monthly Cutoff & Close Cadence',
                objective: 'Close the prior month on a fixed calendar rule so allocation reviews are comparable month to month.',
                body:
                  '<p>Without a cutoff, “this month” never ends and drift hides inside unfinished books. Choose a <strong>monthly close date</strong> — commonly by the 7th of the following month — and treat everything after cutoff as the new cycle.</p>' +
                  '<p>Close means: ledger complete through the last day, known transfers entered, and a one-page variance note written before you change next month’s plan.</p>',
                exercise: {
                  title: 'Recurring Monthly Close Checklist',
                  prompt: 'Install a close ritual you will finish by the 7th of each month.',
                  steps: [
                    'Pick your close deadline (e.g., by the 7th) and put it on your calendar as a recurring block.',
                    'List the five close steps you will always run (export/print ledger, mark last day, enter pending transfers, total inflows/outflows, write variance note).',
                    'Run a dry close on last month’s data once this week.',
                    'Write who owns the close if you share a household cash-flow picture.'
                  ]
                }
              },
              {
                id: 'fm-1-3',
                title: 'Separating Raw History from Allocation Decisions',
                objective: 'Keep the ledger factual; make allocation choices in a separate planning pass.',
                body:
                  '<p>Mixing history with intentions creates fiction. Raw history answers “what happened.” Allocation answers “where should the next dollar go.” When you blend them, you rewrite the past to justify the plan.</p>' +
                  '<p>Use two passes: (1) lock the historical column, (2) map upcoming commitments and bucket targets against take-home income. Adjust the plan forward — never erase yesterday’s lines to make percentages look tidy.</p>',
                exercise: {
                  title: 'Historical vs Upcoming Commitments Audit',
                  prompt: 'Split last month’s reality from next month’s commitments.',
                  steps: [
                    'Freeze last month’s ledger (no edits except correcting typos).',
                    'On a second page, list upcoming fixed commitments for the next 30 days with due dates and amounts.',
                    'Mark each upcoming item as Necessities / Velocity / Reserve / Lifestyle / Growth / Legacy (or Unassigned).',
                    'Note any commitment that has no funding source in the next paycheck cycle.'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 1 Workbook Checklist & Reflection',
              checklist: [
                'Single-column ledger template created',
                '14-day logging streak started or completed',
                'Monthly close date chosen and calendared',
                'Prior month closed at least once using the checklist',
                'Historical ledger separated from upcoming-commitment list'
              ],
              reflections: [
                'Where did cash-flow visibility break down most often this month?',
                'What would make the monthly close finishable in under 30 minutes?',
                'Which upcoming commitment currently has no clear funding source?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 1 Knowledge Check',
              questions: [
                q(
                  'What is the primary purpose of the single-column ledger?',
                  [
                    'To assign every dollar to a FACTS bucket while spending',
                    'To capture chronological cash-flow history in one trusted record',
                    'To replace the six-bucket architecture',
                    'To forecast investment returns'
                  ],
                  1,
                  'The ledger records what happened. Bucket decisions happen in a separate allocation pass.'
                ),
                q(
                  'Why set a fixed monthly close cadence (for example, by the 7th)?',
                  [
                    'So months become comparable and unfinished books cannot hide drift',
                    'So banks automatically reset balances',
                    'So you can skip logging during the first week',
                    'So credit scores update faster'
                  ],
                  0,
                  'A cutoff creates a closed period you can review, score, and improve against.'
                ),
                q(
                  'How should historical lines relate to upcoming allocation decisions?',
                  [
                    'Edit past lines so percentages always look perfect',
                    'Delete fees so Necessities stays under target',
                    'Lock history, then plan forward with upcoming commitments separately',
                    'Ignore history once the next paycheck arrives'
                  ],
                  2,
                  'History stays factual; allocation adjusts the future, not the past.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Marcus — Scattered Notes & Monthly Close Fix',
              persona: 'Marcus',
              setup:
                'Marcus tracks spending across texts to himself, bank alerts, and a sticky note on his monitor. Mid-month he “feels fine,” then the last week of the month is a scramble. He has never closed a month on paper.',
              challenge:
                'Install a single-column standard and a close cadence so next month starts with a clear baseline.',
              steps: [
                'Consolidate last 30 days of notes into one chronological column (estimate only where a receipt is truly missing; mark estimates).',
                'Declare a close deadline: complete prior-month close by the 7th.',
                'Create the five-step close checklist and run it once on the consolidated month.',
                'Start a fresh single-column ledger for the new cycle with a 24-hour logging rule.'
              ],
              solution:
                'Marcus’s fix is operational, not motivational: one ledger, one cutoff, one close ritual. After the first closed month he can measure variance honestly and fund the next cycle without guesswork.'
            }
          },
          {
            id: 'fm-m2',
            number: 2,
            title: 'The Six-Bucket Allocation Architecture',
            objective:
              'Map Necessities, Velocity, Reserve, Lifestyle, Growth, and Legacy; calibrate percentages to real take-home cash; enforce sweep boundaries.',
            lessons: [
              {
                id: 'fm-2-1',
                title: 'Mapping the Six Buckets',
                objective: 'State each bucket’s job in one sentence so money has a mission before it arrives.',
                body:
                  '<p>FACTS Money uses six purpose-driven buckets. Defaults are a teaching baseline (often shown as 50/10/10/10/10/10); your live split must always total <strong>100% of take-home</strong>.</p>' +
                  '<ol><li><strong>Necessities</strong> — housing, utilities, food, transport, required insurance.</li>' +
                  '<li><strong>Velocity</strong> — debt paydown and interest recovery momentum.</li>' +
                  '<li><strong>Reserve</strong> — liquid runway and shock absorption.</li>' +
                  '<li><strong>Lifestyle</strong> — discretionary quality-of-life spending after the system is funded.</li>' +
                  '<li><strong>Growth</strong> — long-term capital for building financial freedom.</li>' +
                  '<li><strong>Legacy</strong> — giving, mentorship, and generational transfer of value.</li></ol>',
                exercise: {
                  title: 'One-Sentence Purpose Rule',
                  prompt: 'Write one sentence purpose for each of the six buckets in your own words.',
                  steps: [
                    'Write a purpose sentence for Necessities, Velocity, Reserve, Lifestyle, Growth, and Legacy.',
                    'Circle any sentence that still sounds like “misc” or “leftover.”',
                    'Rewrite circled sentences until each has a clear job.',
                    'Post the six sentences where you allocate (desk card or phone note).'
                  ]
                }
              },
              {
                id: 'fm-2-2',
                title: 'Calibrating Percentages to Real Cash Flow',
                objective: 'Build a 100% take-home split that fits actual income and fixed commitments.',
                body:
                  '<p>Percentages are tools, not trophies. Start from take-home income for a normal cycle. Fund Necessities from real bills first. Then distribute the remainder across Velocity, Reserve, Lifestyle, Growth, and Legacy so the row sums to 100%.</p>' +
                  '<p>If Necessities consume more than the teaching baseline, raise that bucket and temporarily compress Lifestyle/Growth — do not pretend the bills are smaller.</p>',
                exercise: {
                  title: '100% Take-Home Baseline Split',
                  prompt: 'Create one allocation table that totals exactly 100% of take-home.',
                  steps: [
                    'Write monthly take-home (or average of last three months if variable).',
                    'List Necessities dollars from known bills; convert to % of take-home.',
                    'Assign remaining % across the other five buckets.',
                    'Confirm the six percentages sum to 100% and note one trade-off you accepted.'
                  ]
                }
              },
              {
                id: 'fm-2-3',
                title: 'Account Sweeps & Boundary Discipline',
                objective: 'Define when money moves between accounts and what triggers a boundary reset.',
                body:
                  '<p>Buckets need boundaries. A common pattern is operating cash for Necessities/Lifestyle, then scheduled sweeps into Reserve, Velocity, Growth, and Legacy accounts or envelopes. The sweep sequence matters: fund the plan, then move surplus — do not raid Reserve for Lifestyle without a written reset rule.</p>',
                exercise: {
                  title: 'Sweep Sequence & Boundary Triggers',
                  prompt: 'Document your sweep order and the events that force a boundary review.',
                  steps: [
                    'List accounts/envelopes you will use for each bucket (even if some share an account for now).',
                    'Write the sweep sequence after payday (order of moves).',
                    'Define three boundary triggers (e.g., Reserve dipped, Lifestyle overspend two weeks running, unexpected fee).',
                    'For each trigger, write the next action (pause Lifestyle, restore Reserve, re-close the month).'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 2 Workbook Checklist & Reflection',
              checklist: [
                'Six one-sentence purpose rules written',
                '100% take-home baseline split completed',
                'Sweep sequence documented',
                'Three boundary triggers defined',
                'At least one payday practice sweep scheduled'
              ],
              reflections: [
                'Which bucket purpose sentence was hardest to write cleanly?',
                'What % trade-off did you accept to keep Necessities honest?',
                'Which boundary trigger is most likely to fire in the next 60 days?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 2 Knowledge Check',
              questions: [
                q(
                  'What must always be true of a FACTS allocation split?',
                  [
                    'Growth must stay at exactly 10%',
                    'Lifestyle must be funded first',
                    'Bucket percentages of take-home must total 100%',
                    'Velocity must equal Reserve'
                  ],
                  2,
                  'The non-negotiable rule is a complete 100% assignment of take-home cash flow.'
                ),
                q(
                  'If Necessities exceed the teaching baseline, the disciplined response is to:',
                  [
                    'Hide the overage in Lifestyle',
                    'Raise Necessities and compress other discretionary buckets until the math is honest',
                    'Stop logging Necessities purchases',
                    'Skip the monthly close'
                  ],
                  1,
                  'Honesty beats cosmetics. Adjust the plan to reality, then improve the underlying costs over time.'
                ),
                q(
                  'What is a boundary trigger in this architecture?',
                  [
                    'A marketing promotion',
                    'An event that forces a review or reset of sweep/spending rules',
                    'A bank holiday',
                    'A new app notification theme'
                  ],
                  1,
                  'Triggers keep the system from silently drifting when cash behavior breaks the plan.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Elena — Single-Account Drift & Scheduled Sweep Fix',
              persona: 'Elena',
              setup:
                'Elena allocates on paper at 50/10/10/10/10/10 but keeps everything in one checking account. By mid-month Lifestyle has eaten Reserve and Velocity “on paper only.”',
              challenge:
                'Create a minimum viable sweep sequence that protects Reserve and Velocity without requiring a perfect bank setup on day one.',
              steps: [
                'Keep Necessities/Lifestyle operating balance explicit with a weekly ceiling.',
                'On payday, sweep Reserve and Velocity amounts to a second account (or labeled sub-balances) before discretionary spending.',
                'Write a trigger: if operating balance drops below Necessities runway for the remaining days, Lifestyle pauses.',
                'Re-run the 100% split using actual take-home after the first protected payday.'
              ],
              solution:
                'Elena’s leak was boundary failure, not math failure. Scheduled sweeps before Lifestyle spending restore the architecture even while she still simplifies accounts.'
            }
          },
          {
            id: 'fm-m3',
            number: 3,
            title: 'Tier Progression & Operational Consistency',
            objective:
              'Prefer consistency over perfection, handle irregular income with baseline/surplus rules, and review readiness across multi-cycle milestones.',
            lessons: [
              {
                id: 'fm-3-1',
                title: 'Consistency Over Perfection',
                objective: 'Install a minimum viable close you can finish even on overloaded weeks.',
                body:
                  '<p>Missed closes compound faster than imperfect closes. A 10-minute minimum viable close (totals in, totals out, one variance sentence, next payday reminder) beats a abandoned “perfect” workbook.</p>',
                exercise: {
                  title: '10-Minute Minimum Viable Close',
                  prompt: 'Design and time a close that fits a chaotic week.',
                  steps: [
                    'Write a 4-line close script you can finish in ≤10 minutes.',
                    'Run it once with a timer.',
                    'Mark which step took longest and simplify it.',
                    'Schedule the short close as your busy-month fallback.'
                  ]
                }
              },
              {
                id: 'fm-3-2',
                title: 'Navigating Variable & Irregular Income',
                objective: 'Separate baseline funding from surplus deployment when paychecks fluctuate.',
                body:
                  '<p>Variable income needs two rules: (1) a baseline allocation funded from a conservative expected inflow, (2) a surplus rule for anything above baseline. Do not spend a high month as if it were the new permanent Necessities floor.</p>',
                exercise: {
                  title: 'Baseline vs Surplus Inflow Rule',
                  prompt: 'Write a two-part rule for irregular pay.',
                  steps: [
                    'Define baseline take-home (e.g., average of lowest two of last four checks).',
                    'Allocate 100% of baseline across the six buckets.',
                    'Write a surplus split for dollars above baseline (example: 50% Velocity/Reserve, 30% Growth, 20% Lifestyle).',
                    'State what you will not do with surplus (e.g., permanently raise Lifestyle floor).'
                  ]
                }
              },
              {
                id: 'fm-3-3',
                title: 'Milestone Reviews & Tier Readiness',
                objective: 'Score three consecutive cycles before claiming the next operational tier.',
                body:
                  '<p>Tier readiness is evidence: closed months, funded Reserve contributions, and kept sweep boundaries. A three-cycle self-score prevents promoting yourself on one lucky paycheck.</p>',
                exercise: {
                  title: '3-Cycle Consistency Self-Score',
                  prompt: 'Score the last three money cycles from 0–5 on close, logging, and boundary discipline.',
                  steps: [
                    'For each of the last three cycles, score close completed (0–5).',
                    'Score logging completeness (0–5).',
                    'Score boundary/sweep adherence (0–5).',
                    'Average the nine scores; write one readiness gap to fix before the next progression claim.'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 3 Workbook Checklist & Reflection',
              checklist: [
                '10-minute minimum viable close script written and timed',
                'Busy-month fallback scheduled',
                'Baseline take-home defined',
                'Surplus split rule written',
                'Three-cycle self-score completed'
              ],
              reflections: [
                'What perfectionism habit delays your close?',
                'How will you keep Lifestyle from absorbing a high-commission month?',
                'Which consistency score is lowest across three cycles?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 3 Knowledge Check',
              questions: [
                q(
                  'Why prefer a 10-minute minimum viable close over an abandoned perfect workbook?',
                  [
                    'Because short closes raise credit scores',
                    'Because consistency compounds and unfinished months hide drift',
                    'Because banks require 10-minute closes',
                    'Because FACTS forbids detailed audits'
                  ],
                  1,
                  'Operational consistency creates comparable periods; skipped closes erase the learning loop.'
                ),
                q(
                  'In variable income, surplus dollars should generally:',
                  [
                    'Permanently raise the Necessities floor immediately',
                    'Follow a pre-written surplus split after baseline is funded',
                    'Stay unallocated as a reward',
                    'Replace the need for a monthly close'
                  ],
                  1,
                  'Baseline funds the system; surplus follows a written rule so high months do not rewrite the architecture.'
                ),
                q(
                  'What is the point of a three-cycle readiness score?',
                  [
                    'To delay all progress forever',
                    'To replace logging',
                    'To require multi-cycle evidence before claiming the next tier of operational consistency',
                    'To calculate tax refunds'
                  ],
                  2,
                  'One good month is noise; three cycles show whether the system is actually running.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Devon — Variable Commission Checks & Busy-Month Fallback',
              persona: 'Devon',
              setup:
                'Devon’s commissions swing wildly. Strong months feel abundant; weak months break Necessities. Busy travel weeks mean the full workbook never gets finished.',
              challenge:
                'Install baseline/surplus rules and a 10-minute busy-month close so the system survives both feast and scramble.',
              steps: [
                'Set baseline from the lowest two of the last four commission months.',
                'Allocate 100% of baseline; write a surplus split favoring Reserve and Velocity until runway is stable.',
                'Adopt the 10-minute close as the travel-week default.',
                'Self-score three cycles before increasing Lifestyle %.'
              ],
              solution:
                'Devon stops treating peak commissions as the new normal. Baseline protects Necessities; surplus rebuilds Reserve/Velocity; the short close keeps the chain unbroken on travel weeks.'
            }
          },
          {
            id: 'fm-m4',
            number: 4,
            title: 'Applied Tools, Audits & Execution Reviews',
            objective:
              'Run receipt/subscription audits, compare rates/terms as literacy exercises, and close with a printable monthly allocation audit sheet.',
            lessons: [
              {
                id: 'fm-4-1',
                title: 'Receipt Reviews & Subscription Audits',
                objective: 'Classify recurring spends as Keep, Renegotiate, or Cancel within a 30-day window.',
                body:
                  '<p>Leaks often look like small automatic charges. A 30-day Keep / Renegotiate / Cancel audit turns receipts and subscriptions into decisions instead of background noise.</p>',
                exercise: {
                  title: '30-Day Keep / Renegotiate / Cancel Audit',
                  prompt: 'Review every recurring charge from the last 30 days.',
                  steps: [
                    'List every subscription/recurring charge with monthly cost.',
                    'Tag each Keep, Renegotiate, or Cancel.',
                    'For Renegotiate/Cancel, write the action date.',
                    'Total monthly dollars freed if Renegotiate/Cancel succeed.'
                  ]
                }
              },
              {
                id: 'fm-4-2',
                title: 'Rate & Terms Comparisons',
                objective: 'Benchmark at least two bills on rate, term, and switching friction — as educational comparison, not a product pitch.',
                body:
                  '<p>Rate literacy means reading the number you pay and the conditions attached. Compare current terms to at least one alternative illustration (provider site, statement, or public rate sheet). Decide nothing from marketing claims alone; document fees, terms, and switching costs.</p>',
                exercise: {
                  title: 'Two-Bill Rate Benchmark',
                  prompt: 'Benchmark two recurring bills side by side.',
                  steps: [
                    'Pick two bills (e.g., insurance and connectivity).',
                    'Record current rate/fee, term length, and cancellation friction.',
                    'Find one alternative illustration for each and record the same fields.',
                    'Write one question you would ask a licensed specialist before changing either bill.'
                  ]
                }
              },
              {
                id: 'fm-4-3',
                title: 'Monthly Allocation Audit',
                objective: 'Compare target vs actual bucket percentages and print the Monthly Close & Six-Bucket Audit Sheet.',
                body:
                  '<p>The monthly allocation audit asks: for each bucket, what % did we target, what % actually moved, and what is the variance story? Use the printable sheet below every close.</p>',
                exercise: {
                  title: 'Target vs Actual Variance + Printable Audit Sheet',
                  prompt: 'Complete one monthly variance table and print the audit sheet.',
                  steps: [
                    'Enter target % for all six buckets (must total 100%).',
                    'Enter actual % from the closed month.',
                    'Compute variance and write one sentence per bucket over/under by more than 3 points.',
                    'Print the Monthly Close & Six-Bucket Audit Sheet and file it with the closed ledger.'
                  ]
                },
                printableId: 'monthly-audit-sheet'
              }
            ],
            workbook: {
              title: 'Module 4 Workbook Checklist & Reflection',
              checklist: [
                '30-day subscription audit completed',
                'Keep/Renegotiate/Cancel actions dated',
                'Two-bill rate benchmark completed',
                'Target vs actual variance table filled',
                'Monthly Close & Six-Bucket Audit Sheet printed or saved'
              ],
              reflections: [
                'Which recurring charge surprised you most?',
                'What switching friction is blocking a rate change?',
                'Which bucket variance will you attack first next month?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 4 Knowledge Check',
              questions: [
                q(
                  'The Keep / Renegotiate / Cancel audit is designed to:',
                  [
                    'Predict markets',
                    'Turn recurring charges into dated decisions',
                    'Replace six-bucket allocation',
                    'Approve loans'
                  ],
                  1,
                  'The audit converts automatic spend into explicit choices with action dates.'
                ),
                q(
                  'When comparing bill rates/terms educationally, you should also document:',
                  [
                    'Only the advertised headline rate',
                    'Fees, term length, and switching friction',
                    'Your neighbor’s opinion only',
                    'Credit-repair tactics'
                  ],
                  1,
                  'Headline rates without fees/terms/friction produce incomplete comparisons.'
                ),
                q(
                  'A monthly allocation audit primarily compares:',
                  [
                    'Social media budgets',
                    'Target bucket % vs actual movement with a variance story',
                    'Investment tips from friends',
                    'Tax loopholes'
                  ],
                  1,
                  'Target vs actual variance is the execution review that feeds the next cycle’s plan.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Priya — $260/mo Cash-Flow Leak & Insurance Renewal Audit',
              persona: 'Priya',
              setup:
                'Priya’s closed ledger shows about $260/month in overlapping subscriptions and an insurance renewal approaching with no rate comparison on file.',
              challenge:
                'Recover the leak and complete a two-bill style renewal comparison before auto-renew.',
              steps: [
                'Run Keep/Renegotiate/Cancel on all recurring charges; total the recoverable $260 path.',
                'Date each Cancel/Renegotiate action within 14 days.',
                'Benchmark current insurance terms vs one alternative illustration; list fees and switching friction.',
                'Redirect recovered dollars into the written surplus/Reserve rule from Module 3.'
              ],
              solution:
                'Priya treats $260 as system fuel, not a lifestyle upgrade by default. The renewal comparison is documented literacy — any change still respects licensed/insurance boundaries and her own switching costs.'
            },
            printableSheets: [
              {
                id: 'monthly-audit-sheet',
                title: 'Monthly Close & Six-Bucket Audit Sheet',
                fields: [
                  'Month / Year',
                  'Close completed on (date)',
                  'Take-home total ($)',
                  'Necessities target % / actual % / variance',
                  'Velocity target % / actual % / variance',
                  'Reserve target % / actual % / variance',
                  'Lifestyle target % / actual % / variance',
                  'Growth target % / actual % / variance',
                  'Legacy target % / actual % / variance',
                  'Sum of targets (must = 100%)',
                  'Top variance story (1–3 sentences)',
                  'Subscription actions dated this close',
                  'Next payday sweep reminder'
                ]
              }
            ]
          }
        ]
      },
      {
        id: 'financial-revolution',
        title: 'The Financial Revolution',
        eyebrow: 'Financial freedom architecture & stewardship',
        icon: '⚔️',
        summary:
          'Rewire defaults into written rules, defend liquidity and risk, expand cash flow by life stage, and build household continuity systems that outlast one person.',
        modules: [
          {
            id: 'fr-m1',
            number: 1,
            title: 'Rewiring Financial Mindsets & Institutional Realities',
            objective:
              'Replace reactive habits with written rules, understand credit/liquidity/leverage trade-offs at a literacy level, and know when to involve licensed specialists.',
            lessons: [
              {
                id: 'fr-1-1',
                title: 'From Reactive Habits to Deliberate Architecture',
                objective: 'Convert three default money habits into written operating rules.',
                body:
                  '<p>Most cash-flow damage is habitual, not mysterious. Reactive habits (swipe first, reconcile never; borrow for lifestyle; ignore statements) become architecture only when written as rules you can audit.</p>',
                exercise: {
                  title: '3 Default Habits → Written Rules',
                  prompt: 'Name three reactive habits and rewrite each as a standing rule.',
                  steps: [
                    'List three default habits that currently run your money week.',
                    'Rewrite each as a positive rule (If X, then Y).',
                    'Add a weekly check that proves the rule was followed.',
                    'Share one rule with an accountability partner if available.'
                  ]
                }
              },
              {
                id: 'fr-1-2',
                title: 'How Credit, Liquidity & Leverage Actually Work',
                objective: 'Map trade-offs between credit cost, cash buffers, and leverage risk in plain language.',
                body:
                  '<p>Credit is a cost and a tool. Liquidity is optionality. Leverage amplifies outcomes in both directions. Literacy means seeing the trade-off table before emotions or marketing scripts decide.</p>',
                exercise: {
                  title: 'Credit / Debt / Cash Trade-off Table',
                  prompt: 'Build a simple trade-off table for one real decision you face.',
                  steps: [
                    'Pick one decision (e.g., pay debt faster vs hold cash buffer).',
                    'Columns: Option | Near-term cash impact | Interest/fee impact | Flexibility impact | Risk note.',
                    'Fill two options minimum.',
                    'Circle the option that best matches your written Reserve and Velocity rules.'
                  ]
                }
              },
              {
                id: 'fr-1-3',
                title: 'Educational Clarity & Licensed Boundaries',
                objective: 'Identify situations that require a licensed specialist rather than DIY educational frameworks.',
                body:
                  '<p>FACTS and The Financial Revolution teach frameworks. They do not replace CPAs, attorneys, licensed advisors, lenders, or insurance professionals. Boundary literacy protects you from treating educational illustrations as personalized directives.</p>',
                exercise: {
                  title: '3 Situations → Licensed Specialist',
                  prompt: 'List three situations in your life that require a licensed professional.',
                  steps: [
                    'Write three situations (tax complexity, contract/entity, insurance claim, credit dispute strategy, loan structuring, etc.).',
                    'Name the specialist type for each (CPA, attorney, agent, etc.).',
                    'Write one question you would bring to that specialist.',
                    'Note what educational homework you will complete before the meeting.'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 1 Workbook Checklist & Reflection',
              checklist: [
                'Three habits rewritten as rules',
                'Weekly proof check defined for each rule',
                'Credit/liquidity/leverage trade-off table completed',
                'Three licensed-boundary situations listed',
                'Educational vs advisory line restated in your own words'
              ],
              reflections: [
                'Which reactive habit costs you the most each month?',
                'Where are you tempted to treat educational content as personalized advice?',
                'Which specialist conversation is most overdue?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 1 Knowledge Check',
              questions: [
                q(
                  'A written money rule is more useful than a vague intention because it is:',
                  [
                    'Secret',
                    'Auditable and testable week to week',
                    'Guaranteed to raise income',
                    'A substitute for a ledger'
                  ],
                  1,
                  'Rules can be checked; intentions cannot.'
                ),
                q(
                  'Liquidity primarily provides:',
                  [
                    'Higher guaranteed investment returns',
                    'Optional capacity to absorb shocks without forced decisions',
                    'Free credit forever',
                    'Automatic debt forgiveness'
                  ],
                  1,
                  'Cash buffers buy time and choice when stress hits.'
                ),
                q(
                  'Educational platforms should be treated as:',
                  [
                    'Personalized fiduciary advice',
                    'A replacement for tax counsel',
                    'Literacy frameworks that stop where licensed advice begins',
                    'Loan approval systems'
                  ],
                  2,
                  'Frameworks educate; licensed professionals advise within regulated scopes.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Jordan — 24% APR vs Idle Cash & Licensed Tax Boundary',
              persona: 'Jordan',
              setup:
                'Jordan holds idle cash while carrying a 24% APR balance and is guessing at a complex tax question from a forum thread.',
              challenge:
                'Use a trade-off table for the cash-vs-debt decision and route the tax question to a licensed professional.',
              steps: [
                'Build the credit/cash trade-off table for paying the APR balance vs holding the buffer.',
                'Align the choice with written Reserve minimum and Velocity rules.',
                'Write the tax question for a CPA/EA; do not act on forum answers.',
                'Schedule the specialist conversation and complete educational prep notes first.'
              ],
              solution:
                'Jordan separates framework math from licensed tax counsel. The APR decision becomes a documented trade-off against Reserve rules, not a vibe-based swipe of the cash pile.'
            }
          },
          {
            id: 'fr-m2',
            number: 2,
            title: 'Capital Defense, Liquidity & Risk Control',
            objective:
              'Build runway before aggressive expansion, name structural vulnerabilities, and stress-test the setup with a tighter-cash pause list.',
            lessons: [
              {
                id: 'fr-2-1',
                title: 'Building Liquidity Before Aggressive Expansion',
                objective: 'Calculate reserve runway in months from essential monthly outflow.',
                body:
                  '<p>Expansion on a thin runway turns normal volatility into crisis. Runway = liquid reserves ÷ essential monthly outflow. Know the number before increasing Lifestyle, leverage, or illiquid commitments.</p>',
                exercise: {
                  title: 'Reserve Runway (Months)',
                  prompt: 'Calculate current runway.',
                  steps: [
                    'Total liquid reserves you could access within days (exclude fragile or speculative amounts you do not treat as cash).',
                    'Total essential monthly outflow (Necessities-level).',
                    'Divide reserves by essential outflow = months of runway.',
                    'Write a target runway and the monthly Reserve contribution required to reach it.'
                  ]
                }
              },
              {
                id: 'fr-2-2',
                title: 'Identifying Structural & Interest Vulnerabilities',
                objective: 'Name top vulnerabilities and a 60-day mitigation for each.',
                body:
                  '<p>Structural vulnerabilities include income concentration, high APR balances, single points of failure in clients/employers, and illiquid commitments that trap cash. Interest vulnerabilities are costs that compound against you while you delay.</p>',
                exercise: {
                  title: 'Top 3 Vulnerabilities & 60-Day Mitigations',
                  prompt: 'List three vulnerabilities and one mitigation action for each within 60 days.',
                  steps: [
                    'Brainstorm vulnerabilities across income, debt cost, liquidity, and concentration.',
                    'Pick the top three by downside severity.',
                    'Assign one mitigation action and owner for each within 60 days.',
                    'Put the three dates on your calendar.'
                  ]
                }
              },
              {
                id: 'fr-2-3',
                title: 'Stress-Testing Your Financial Setup',
                objective: 'Create a 30-day tighter-cash-flow pause list before you need it.',
                body:
                  '<p>Stress tests are rehearsals. A pre-written pause list (what you cut first, what you protect, what you communicate) prevents panic edits during a real squeeze.</p>',
                exercise: {
                  title: '30-Day Tighter Cash-Flow Pause List',
                  prompt: 'Write the pause list for a sudden 20–30% income drop.',
                  steps: [
                    'List Lifestyle items you would pause within 7 days.',
                    'List Necessities you would renegotiate within 30 days.',
                    'List what you will protect (Reserve floor, critical insurance, etc.).',
                    'Write the first three people/institutions you would contact and why.'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 2 Workbook Checklist & Reflection',
              checklist: [
                'Runway months calculated',
                'Target runway written',
                'Top 3 vulnerabilities listed',
                '60-day mitigations calendared',
                '30-day pause list completed'
              ],
              reflections: [
                'Is your runway long enough for your actual income volatility?',
                'Which vulnerability has the largest downside if ignored 60 more days?',
                'What would you regret not protecting in a cash squeeze?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 2 Knowledge Check',
              questions: [
                q(
                  'Reserve runway is best described as:',
                  [
                    'Credit limit divided by wants',
                    'Liquid reserves divided by essential monthly outflow',
                    'Investment returns divided by fees',
                    'Gross salary divided by 12'
                  ],
                  1,
                  'Runway measures how many months essential costs can be covered from liquid reserves.'
                ),
                q(
                  'Income concentration is a structural vulnerability because:',
                  [
                    'It always increases taxes',
                    'A single client/employer shock can collapse cash flow',
                    'It prevents using a ledger',
                    'It guarantees higher APR'
                  ],
                  1,
                  'Concentration risk means one failure point can break the system.'
                ),
                q(
                  'A pre-written pause list helps because:',
                  [
                    'It replaces insurance',
                    'It removes the need for reserves',
                    'It reduces panic decision-making during a real squeeze',
                    'It is required by banks'
                  ],
                  2,
                  'Rehearsed cuts and protections beat improvisation under stress.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Tanya — 1-Month Runway, 85% Single-Client Concentration & Illiquid Deal Check',
              persona: 'Tanya',
              setup:
                'Tanya has about one month of runway, 85% of revenue from one client, and is considering an illiquid deal that would lock cash for a year.',
              challenge:
                'Defend capital before expansion: quantify runway, mitigate concentration, and stress-test the deal against the pause list.',
              steps: [
                'Calculate runway and set a target before any illiquid commitment.',
                'Write a 60-day mitigation for client concentration (pipeline actions, retainer terms, second client outreach).',
                'Run the deal through the pause-list lens: what breaks if the client churns in 30 days?',
                'Defer the illiquid deal until runway and concentration mitigations are in motion.'
              ],
              solution:
                'Tanya treats liquidity and concentration as first-order risks. Expansion waits until the defense layer can survive a single-client shock.'
            }
          },
          {
            id: 'fr-m3',
            number: 3,
            title: 'Multi-Stage Financial Freedom & Cash-Flow Expansion',
            objective:
              'Match strategy to life/business stage, write surplus-split compounding rules, and simplify systems as you scale.',
            lessons: [
              {
                id: 'fr-3-1',
                title: 'Matching Strategy to Life & Business Stages',
                objective: 'Identify whether you are stabilizing, building, or scaling — and prioritize accordingly.',
                body:
                  '<p>Stabilizing prioritizes visibility, Necessities honesty, and Reserve. Building prioritizes Velocity and consistent Growth contributions. Scaling prioritizes system control so complexity does not erase gains.</p>',
                exercise: {
                  title: 'Stage Priority Exercise',
                  prompt: 'Choose your stage and list top three priorities.',
                  steps: [
                    'Mark stabilizing, building, or scaling (or a hybrid with a primary).',
                    'List three priorities that match that stage.',
                    'Strike any priority that belongs to a later stage.',
                    'Write one behavior you will stop because it belongs to the wrong stage.'
                  ]
                }
              },
              {
                id: 'fr-3-2',
                title: 'Reinvestment Discipline & Compounding Mechanics',
                objective: 'Create a surplus-split rule that compounds without starving defenses.',
                body:
                  '<p>Compounding needs fuel and time. A surplus-split rule pre-assigns dollars above baseline so “extra” does not silently become Lifestyle. Defense (Reserve/Velocity) still gets a share until runway targets are met.</p>',
                exercise: {
                  title: 'Surplus-Split Rule',
                  prompt: 'Write a surplus split that totals 100% of dollars above baseline.',
                  steps: [
                    'Define what counts as surplus.',
                    'Assign % to Reserve/Velocity/Growth/Legacy/Lifestyle.',
                    'Confirm the split totals 100%.',
                    'State the runway or debt condition that would change the split.'
                  ]
                }
              },
              {
                id: 'fr-3-3',
                title: 'Scaling Systems Without Losing Control',
                objective: 'Simplify workflows and accounts so growth does not create fog.',
                body:
                  '<p>Scale fails when accounts multiply without owners, closes slip, and nobody can see cash truth in 10 minutes. Simplification is a growth skill: fewer accounts, clearer owners, shorter close scripts.</p>',
                exercise: {
                  title: 'Workflow / Account Simplification',
                  prompt: 'Cut noise without cutting control.',
                  steps: [
                    'List every account/envelope involved in monthly cash flow.',
                    'Mark each Keep, Merge, or Close-candidate.',
                    'Write the single weekly workflow that must remain (log → sweep → skim variance).',
                    'Remove one redundant step this week.'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 3 Workbook Checklist & Reflection',
              checklist: [
                'Primary stage selected',
                'Three stage-matched priorities written',
                'Surplus-split rule completed (100%)',
                'Account Keep/Merge/Close map done',
                'One redundant step removed'
              ],
              reflections: [
                'Where are you acting like a later stage than your runway supports?',
                'Does your surplus split still protect Reserve?',
                'Which account creates the most fog during close?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 3 Knowledge Check',
              questions: [
                q(
                  'Stabilizing stage priorities should emphasize:',
                  [
                    'Maximum leverage immediately',
                    'Visibility, Necessities honesty, and Reserve',
                    'Closing all Growth accounts',
                    'Ignoring the ledger'
                  ],
                  1,
                  'Stabilizing builds the floor before aggressive expansion.'
                ),
                q(
                  'A surplus-split rule exists to:',
                  [
                    'Replace take-home allocation',
                    'Pre-assign dollars above baseline so extras follow the architecture',
                    'Hide Lifestyle spending',
                    'Avoid monthly closes'
                  ],
                  1,
                  'Surplus rules keep windfalls from silently rewriting the plan.'
                ),
                q(
                  'Simplifying accounts while scaling primarily protects:',
                  [
                    'Control and close visibility',
                    'Marketing aesthetics',
                    'Tax evasion',
                    'Credit utilization games'
                  ],
                  0,
                  'Clarity preserves control as complexity rises.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Andre — Post-Debt Stage Shift & Multi-Account Sprawl Cleanup',
              persona: 'Andre',
              setup:
                'Andre just cleared high-interest consumer debt but still runs eight overlapping accounts and has not rewritten priorities for the building stage.',
              challenge:
                'Shift stage priorities and simplify accounts so Growth can compound without losing close control.',
              steps: [
                'Declare primary stage = building; write three priorities (Velocity mop-up if any remnants, Reserve target, Growth automation).',
                'Map accounts to Keep/Merge/Close.',
                'Write a surplus-split now that high APR is gone.',
                'Collapse to a close that still finishes in one sitting.'
              ],
              solution:
                'Andre’s next risk is complexity, not APR. Stage-matched priorities plus fewer accounts let compounding happen where he can still see it.'
            }
          },
          {
            id: 'fr-m4',
            number: 4,
            title: 'Generational Stewardship & Legacy Architecture',
            objective:
              'Write household principles, document continuity without exposing secrets, and install age-calibrated money habits.',
            lessons: [
              {
                id: 'fr-4-1',
                title: 'Household & Multi-Generational Principles',
                objective: 'Draft three written household money principles everyone can recite.',
                body:
                  '<p>Households fail money conversations when principles are unspoken. Write three principles that govern spending, debt, giving, and conflict resolution — short enough to remember under stress.</p>',
                exercise: {
                  title: '3 Household Money Principles',
                  prompt: 'Write three principles and one example behavior for each.',
                  steps: [
                    'Draft three principles (e.g., we close every month; we do not fund Lifestyle with Reserve).',
                    'Add one observable behavior per principle.',
                    'Review with household stakeholders if applicable.',
                    'Post the final three where planning happens.'
                  ]
                }
              },
              {
                id: 'fr-4-2',
                title: 'Documenting Rules & Continuity Systems',
                objective: 'Build a high-level continuity index without storing passwords or full account numbers.',
                body:
                  '<p>Continuity is stewardship. A continuity index lists where critical documents live, who to call, and what systems exist — not the secrets themselves. Keep credentials in a proper password manager / estate process; the index only points.</p>',
                exercise: {
                  title: 'High-Level Continuity Index',
                  prompt: 'Create an index a trusted person could navigate without receiving your passwords.',
                  steps: [
                    'List categories: banking overview, insurance policies, key advisors, document vault location, household principles sheet.',
                    'For each, write location/pointer only (no passwords, no full account numbers).',
                    'Name a continuity contact and an alternate.',
                    'Schedule an annual index review date.'
                  ]
                }
              },
              {
                id: 'fr-4-3',
                title: 'Age-Calibrated Financial Habits',
                objective: 'Design simple money habits for child, teen, and young-adult stages.',
                body:
                  '<p>Stewardship teaches by stage: younger learners practice earning/saving/giving with tiny loops; teens practice tracking and delayed spending; young adults practice allocation totals and closes. Keep lessons age-fit and shame-free.</p>',
                exercise: {
                  title: 'Child / Teen / Young-Adult Habit Set',
                  prompt: 'Write one habit loop for each stage.',
                  steps: [
                    'Child: one earn/save/give loop with a weekly check-in.',
                    'Teen: one tracking habit plus a delayed-purchase rule.',
                    'Young adult: one mini six-bucket or simplified three-bucket close.',
                    'Pick which loop you can start this month with a real household member or as a template.'
                  ]
                }
              }
            ],
            workbook: {
              title: 'Module 4 Workbook Checklist & Reflection',
              checklist: [
                'Three household principles written',
                'Observable behaviors attached',
                'Continuity index drafted (no secrets stored in the index)',
                'Continuity contact named',
                'Age-calibrated habit loops drafted'
              ],
              reflections: [
                'Which household principle will be hardest to keep under stress?',
                'If something happened tomorrow, could a trusted person find the right doors?',
                'Which age-stage habit can you model this month?'
              ]
            },
            knowledgeCheck: {
              title: 'Module 4 Knowledge Check',
              questions: [
                q(
                  'Household money principles should be:',
                  [
                    'Secret from everyone in the household',
                    'Short, written, and observable in behavior',
                    'Replaced by vibes',
                    'Stored as bank passwords'
                  ],
                  1,
                  'Principles work when people can remember and verify them.'
                ),
                q(
                  'A continuity index should include:',
                  [
                    'All passwords in plain text',
                    'Full account numbers for convenience',
                    'Pointers to where systems/documents live — not the secrets themselves',
                    'Only social media logins'
                  ],
                  2,
                  'The index navigates; secure vaults/password tools hold secrets.'
                ),
                q(
                  'Age-calibrated habits matter because:',
                  [
                    'Children need margin trading accounts',
                    'Each stage can practice stewardship with an appropriately sized loop',
                    'Teens should skip tracking',
                    'Young adults should avoid closes'
                  ],
                  1,
                  'Fit the practice to the learner so discipline compounds across generations.'
                )
              ]
            },
            caseStudy: {
              title: 'Scenario: Carla — Household Continuity Index & 15-Year-Old Allocation Routine',
              persona: 'Carla',
              setup:
                'Carla runs the household books alone. No continuity index exists. Her 15-year-old wants spending freedom without tracking.',
              challenge:
                'Build a pointer-only continuity index and a teen tracking/delayed-purchase routine aligned to household principles.',
              steps: [
                'Draft the continuity index with locations and contacts only.',
                'Write three household principles and review them with the teen.',
                'Install a teen habit: log spends weekly + 48-hour delay on non-essential purchases over a set amount.',
                'Schedule the annual index review and a monthly 15-minute joint money check-in.'
              ],
              solution:
                'Carla removes single-point-of-failure risk and turns the teen’s freedom request into a stewardship practice — tracking plus delay — under shared principles.'
            }
          }
        ]
      }
    ]
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CURRICULUM;
  }
  root.TFR_CURRICULUM = CURRICULUM;
})(typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this);
