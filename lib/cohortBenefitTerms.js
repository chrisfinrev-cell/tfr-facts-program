'use strict';

const { TERMS_VERSION, packet, listPackets } = require('../modules/mod_cohort_invites/packets');

function mapKey(key) {
  const raw = String(key || '').trim().toLowerCase();
  if (raw === 'founder' || raw === 'founders') return 'FOUNDER';
  if (raw === 'prime_100' || raw === 'prime100' || raw === 'hundred') return 'PRIME100';
  const upper = String(key || '').trim().toUpperCase();
  return upper === 'FOUNDER' || upper === 'PRIME100' ? upper : null;
}

function benefitLetter(key) {
  const cohort = mapKey(key);
  if (!cohort) return null;
  const letter = packet(cohort);
  const isFounder = cohort === 'FOUNDER';
  return {
    key: isFounder ? 'founder' : 'prime_100',
    version: letter.termsVersion,
    title: letter.cohortTitle,
    seatLabel: letter.seatLabel,
    seatCount: letter.seatLimit,
    intro: letter.welcomeLetter.split('\n\n')[0] || letter.welcomeLetter,
    benefits: letter.welcomeLetter.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)),
    limits: [
      'The $10 a month Auto Mode utility fee is not waived. It bills separately whenever Auto Mode is used and is excluded from affiliate commissions.',
      'Missing the 1st–7th UTC window forfeits that month’s payout and logs 1 permanent lifetime strike.',
      'Nobody ever loses the referral team they built.'
    ],
    rules: letter.agreementText.split('\n').filter(Boolean),
    welcomeLetter: letter.welcomeLetter,
    agreementText: letter.agreementText,
    acknowledgments: letter.acknowledgments,
    cohortType: cohort
  };
}

function listBenefitLetters() {
  return listPackets().map((item) => benefitLetter(item.cohortType));
}

module.exports = {
  TERMS_VERSION,
  benefitLetter,
  listBenefitLetters
};
