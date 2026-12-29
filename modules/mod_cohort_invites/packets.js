'use strict';

/** @typedef {'FOUNDER'|'PRIME100'} CohortType */

const TERMS_VERSION = '2026-12-v4';
const SEAT_LIMIT = Object.freeze({ FOUNDER: 10, PRIME100: 100 });

const SHARED_RULES_PLAIN = [
  'CONDITIONAL LIFETIME WAIVER & $10 AUTO MODE FEE:',
  '- Your free standard subscription is Conditional Lifetime. It stays active only while you follow the monthly 1st-7th UTC rules and stay in good standing.',
  '- The optional $10.00/month Auto Mode utility fee is not waived and bills separately if turned on. Auto Mode fees are excluded from affiliate commissions.',
  '',
  '1ST-7TH UTC MONTHLY WINDOW, PAYOUT FORFEITURE & TEAM RETENTION:',
  '- Complete your required monthly task/ledger audit between 00:00:01 UTC on the 1st and 23:59:59 UTC on the 7th of each month.',
  '- Missing the 1st-7th UTC window forfeits that month\'s payout (50/50 split on affiliate commissions: 50% rolls up to qualified upline or corporate root for Founders, and 50% goes to the Financial Nitro Boost pool; Founders also forfeit that month\'s 0.5% profit-share slice) and logs 1 permanent lifetime strike.',
  '- Nobody ever loses the referral team they built. Even if a monthly payout is forfeited or 3 strikes occur, your referral team remains yours.',
  '',
  '3-STRIKE RULE:',
  '- Strikes do not start until after Official Launch. Waived Founders and Prime 100 keep a free account while they have fewer than 3 strikes.',
  '- Reaching 3 permanent lifetime strikes ends the conditional lifetime free subscription (moving to standard paid pricing) and removes the Founder or Prime 100 cohort label, returning the account to a standard user. The referral team is kept.'
].join('\n');

const ACKNOWLEDGMENTS = [
  {
    key: 'accepted_terms',
    column: 'accepted_terms',
    label: 'I accept the Conditional Lifetime waiver rules and the 1st–7th UTC window for Your Real Rate of Pay.'
  },
  {
    key: 'accepted_audit_forfeiture',
    column: 'accepted_audit_forfeiture',
    label: 'I accept that missing the 1st–7th UTC window forfeits that month’s payout (50/50 roll-up and Nitro Boost split; Founders also forfeit that month’s 0.5% slice) and logs 1 permanent lifetime strike.'
  },
  {
    key: 'accepted_team_retention',
    column: 'accepted_team_retention',
    label: 'I understand nobody ever loses the referral team they built, even if a monthly payout is forfeited or 3 strikes occur.'
  },
  {
    key: 'accepted_automode_fee_carveout',
    column: 'accepted_automode_fee_carveout',
    label: 'I understand the optional $10.00/month Auto Mode utility fee bills separately if turned on and is excluded from affiliate commissions.'
  }
];

/**
 * @param {{ cohortType: CohortType, inviteCode: string, recipientName?: string|null, onboardingUrl: string }} params
 */
function buildCohortPacket(params) {
  const name = (params.recipientName && String(params.recipientName).trim()) || 'Member';
  const version = TERMS_VERSION;
  const inviteCode = String(params.inviteCode || '');
  const onboardingUrl = String(params.onboardingUrl || '');

  if (params.cohortType === 'FOUNDER') {
    const welcomeLetterPlain = [
      `Hi ${name},`,
      '',
      'Welcome to the Founders Cohort for FACTS Money.',
      'The Founders are a select group of 10 seats, and The Prime 100 is an additional group of 100 for a total of 110 cohort positions.',
      'This welcome letter and agreement act as your onboarding gate: complete your signature below before locking your seat, finishing onboarding, or unlocking your referral link.',
      '',
      'Your Founder Benefits & Rules:',
      '- Conditional Lifetime Subscription: 100% waived standard monthly subscription while following the monthly rules ($10/month Auto Mode utility fee bills separately if used).',
      '- 0.5% (1/2%) Conditional Lifetime Profit Share: Each active Founder gets 0.5% (1/2%) of the net profit pool while in compliance (5.0% total across 10 Founders).',
      '- Freedom Engine: 31% total payout across 5 levels (16% / 8% / 4% / 2% / 1%) in 5-wide by 5-deep squad blocks.',
      '- At Strike 3: You lose your Founder seat/label, leadership rights, 0.5% profit share, and conditional lifetime free subscription, but you keep the referral team you built.',
      '',
      SHARED_RULES_PLAIN,
      '',
      `Invite Code: ${inviteCode}`,
      `Complete Gate & Sign Agreement: ${onboardingUrl}`,
      '',
      'Mister Parks',
      'The Financial Revolution LLC / FACTS Money'
    ].join('\n');

    const agreementTextPlain = [
      'FOUNDERS COHORT AGREEMENT (VERSION 2026-12-v4)',
      'Entity: The Financial Revolution LLC (operating FACTS Money under IP license from T-Dagsis LLC)',
      `Invite Code: ${inviteCode}`,
      '',
      '1. Cohort Cap (10 of 110): Founders are a select group of 10 seats, alongside an additional 100 Prime 100 seats (110 total). Signing this agreement is required to pass the onboarding gate.',
      '2. Profit Pool & Subscription Waiver: Conditional lifetime free standard subscription + 0.5% (1/2%) conditional lifetime net profit share slice per active Founder while meeting the 1st-7th UTC monthly audit window.',
      SHARED_RULES_PLAIN,
      '3. Strike 3 Effect: Reaching 3 lifetime strikes ends the conditional lifetime free subscription, ends the 0.5% profit share, and removes the Founder seat/label and leadership role while keeping the referral team built.'
    ].join('\n');

    return {
      cohortType: 'FOUNDER',
      cohortTitle: 'Founders Cohort (10 of 110)',
      version,
      subjectLine: `Your FACTS Money Founder Invite Code (${inviteCode}) — Welcome Letter & Agreement`,
      welcomeLetterPlain,
      agreementTextPlain
    };
  }

  const welcomeLetterPlain = [
    `Hi ${name},`,
    '',
    'You are invited to join The Prime 100 beta cohort for FACTS Money.',
    'The Founders are a select group of 10, and The Prime 100 is an additional group of 100 for a total of 110 cohort positions.',
    'This welcome letter and agreement act as your onboarding gate: complete your signature below before finishing onboarding or unlocking your referral link.',
    '',
    'Your Prime 100 Benefits & Rules:',
    '- Conditional Lifetime Subscription: 100% waived standard monthly subscription while following the monthly rules ($10/month Auto Mode utility fee bills separately if used).',
    '- Profit Pool Rule: Prime 100 members do not get paid from the profit pool and receive no profit-pool share.',
    '- Freedom Engine: 31% total payout across 5 levels (16% / 8% / 4% / 2% / 1%) in 5-wide by 5-deep squad blocks.',
    '- At Strike 3: You lose your conditional lifetime free subscription (moving to standard paid pricing) and your Prime 100 label/seat, returning to a standard user. You keep the referral team you built.',
    '- Prime 100 members can build an affiliate business. After Official Launch, a Prime 100 tester remains eligible for affiliate payments.',
    '',
    SHARED_RULES_PLAIN,
    '',
    `Invite Code: ${inviteCode}`,
    `Complete Gate & Sign: ${onboardingUrl}`,
    '',
    'Mister Parks',
    'The Financial Revolution LLC / FACTS Money'
  ].join('\n');

  const agreementTextPlain = [
    'THE PRIME 100 COHORT AGREEMENT (VERSION 2026-12-v4)',
    'Entity: The Financial Revolution LLC (operating FACTS Money under IP license from T-Dagsis LLC)',
    `Invite Code: ${inviteCode}`,
    '',
    '1. Cohort Cap (100 after 10 Founders = 110 Total): Limited to an additional 100 verified onboarding completions following the 10 Founders. Signing this agreement is required to pass the onboarding gate.',
    '2. Profit Pool Exclusion & Waiver: Prime 100 members receive no profit-pool share and are not paid from that pool; standard subscription waiver is Conditional Lifetime while meeting the 1st-7th UTC window.',
    SHARED_RULES_PLAIN,
    '3. Strike 3 Effect: Reaching 3 lifetime strikes ends the conditional lifetime free subscription (moving to standard paid pricing) and removes the Prime 100 label/seat, returning the account to a standard user while keeping the referral team built.'
  ].join('\n');

  return {
    cohortType: 'PRIME100',
    cohortTitle: 'The Prime 100 Cohort (100 of 110)',
    version,
    subjectLine: `Your FACTS Money Prime 100 Invite Code (${inviteCode}) — Welcome Letter & Agreement`,
    welcomeLetterPlain,
    agreementTextPlain
  };
}

function packet(cohortType, extras) {
  const key = require('../../lib/cohortNormalization').normalizeCohortName(String(cohortType || '').trim().toUpperCase());
  if (key !== 'FOUNDER' && key !== 'PRIME100') return null;
  const built = buildCohortPacket({
    cohortType: key,
    inviteCode: (extras && extras.inviteCode) || 'YOUR-CODE',
    recipientName: extras && extras.recipientName,
    onboardingUrl: (extras && extras.onboardingUrl) || 'https://www.factsmoney.com/cohort/join'
  });
  return {
    cohort: key,
    cohortType: key,
    seatLabel: key === 'FOUNDER' ? 'Founder' : 'The Prime 100',
    seatLimit: SEAT_LIMIT[key],
    termsVersion: built.version,
    subject: built.subjectLine,
    welcomeLetter: built.welcomeLetterPlain,
    agreementText: built.agreementTextPlain,
    acknowledgments: ACKNOWLEDGMENTS.map((item) => ({ key: item.key, label: item.label })),
    ...built
  };
}

function requiredAckKeys() {
  return ACKNOWLEDGMENTS.map((item) => item.key);
}

function ackColumns() {
  return ACKNOWLEDGMENTS.slice();
}

function listPackets() {
  return [packet('FOUNDER'), packet('PRIME100')];
}

module.exports = {
  TERMS_VERSION,
  SEAT_LIMIT,
  SHARED_RULES_PLAIN,
  ACKNOWLEDGMENTS,
  buildCohortPacket,
  packet,
  requiredAckKeys,
  ackColumns,
  listPackets
};
