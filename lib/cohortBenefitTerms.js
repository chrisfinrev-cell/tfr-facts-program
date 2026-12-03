'use strict';

const TERMS_VERSION = '2026-12-02';

const SHARED_BENEFITS = [
  'A waiver of the FACTS subscription fee for as long as this waiver stands. This is the benefit of the seat.',
  'Your name in the affiliate program carries the badge for this seat.',
  'After you register, you may invite people and build your own affiliate downline on the standard commission schedule. This letter does not raise or lower commission rates.',
  'The admin is not paid an affiliate commission for issuing this seat.'
];

const SHARED_LIMITS = [
  'The $10 a month Auto Mode utility fee is not waived. It is billed separately whenever Auto Mode is used.',
  'Three audit strikes permanently revoke the subscription waiver. After that, the subscription has to be paid. The Auto Mode fee still applies.',
  'This letter does not promise income, investment results, or credit repair. FACTS is an educational allocation system.'
];

function rulesFor(group) {
  return [
    `Sign this letter with your legal name to hold one of the ${group.seatCount} ${group.seatLabel} seats and to receive the subscription waiver.`,
    'The seat and the waiver belong to you. They cannot be sold, shared, or transferred.',
    'The beta non-disclosure agreement still applies.',
    'If this letter is revised, the new version has to be signed before the waiver continues under that version.'
  ];
}

const GROUPS = {
  founder: {
    key: 'founder',
    title: 'Founder Benefit Letter and Rules',
    seatLabel: 'Founder',
    seatCount: 10,
    intro: 'This letter is for one of the 10 Founder seats in the first 110 beta testers of The Financial Revolution. The seat is issued by the admin. Signing it is required to keep the seat and to receive the benefit below.'
  },
  prime_100: {
    key: 'prime_100',
    title: 'The Prime 100 Benefit Letter and Rules',
    seatLabel: 'The Prime 100',
    seatCount: 100,
    intro: 'This letter is for one of The Prime 100 seats in the first 110 beta testers of The Financial Revolution. The seat is issued by the admin. Signing it is required to keep the seat and to receive the benefit below.'
  }
};

function benefitLetter(key) {
  const group = GROUPS[key];
  if (!group) return null;
  const benefits = SHARED_BENEFITS.map((line) => line.replace('this seat', `the ${group.seatLabel} seat`));
  benefits[1] = `Your name in the affiliate program is labeled ${group.seatLabel}.`;
  return {
    key: group.key,
    version: TERMS_VERSION,
    title: group.title,
    seatLabel: group.seatLabel,
    seatCount: group.seatCount,
    intro: group.intro,
    benefits,
    limits: SHARED_LIMITS.slice(),
    rules: rulesFor(group)
  };
}

function listBenefitLetters() {
  return ['founder', 'prime_100'].map((key) => benefitLetter(key));
}

module.exports = {
  TERMS_VERSION,
  benefitLetter,
  listBenefitLetters
};
