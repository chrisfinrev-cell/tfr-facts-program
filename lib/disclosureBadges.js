'use strict';

const FOUNDER_EMAILS = new Set(['chris.finrev@gmail.com']);

const LETTERS = {
  founder: {
    title: 'Founder',
    subject: 'Founder beta invitation — The Financial Revolution',
    paysAffiliate: false,
    disclosure: 'Disclosure: This invitation is from the admin of The Financial Revolution. The admin does not earn an affiliate commission if you join with this Founder beta code. This is not an independent endorsement. Inside the affiliate program, a person who joins with a Founder beta code is labeled Founder on their name. The Founder benefit letter and rules must be signed before this seat and its subscription waiver are active.'
  },
  hundred: {
    title: 'The Prime 100',
    subject: 'Beta invitation: one of The Prime 100 — The Financial Revolution',
    paysAffiliate: false,
    disclosure: 'Disclosure: This invitation is from the admin of The Financial Revolution. This seat is one of The Prime 100 private beta places. The admin or company does not earn an affiliate commission for this invitation. The Prime 100 tester remains eligible to build an affiliate business and to receive affiliate payments after Official Launch. This is not an independent endorsement. Inside the affiliate program, a person who joins with this code is labeled The Prime 100. The Prime 100 benefit letter and rules must be signed before this seat and its subscription waiver are active.'
  },
  member: {
    title: 'Member',
    subject: 'Beta invitation — The Financial Revolution',
    paysAffiliate: true,
    disclosure: 'Disclosure: The person who sent you this invitation may earn an affiliate commission if you join the paid program. That is a paid relationship, not an independent review. Inside the affiliate program, their name is labeled Founder, The Prime 100, and/or Family / Business Partner when those apply.'
  },
  material: {
    title: 'Family / Business Partner',
    subject: 'Disclosure: invitation from a family member or business partner',
    paysAffiliate: true,
    disclosure: 'Disclosure: This invitation is from a family member or business partner of The Financial Revolution. They have a material connection to the company and may earn an affiliate commission if you join. This is not an independent endorsement. Inside the affiliate program, their name is labeled Family / Business Partner, and also Founder or The Prime 100 when those apply.'
  }
};

function normalizeLetter(value) {
  if (value === 'material' || value === 'founder' || value === 'member') return value;
  return 'hundred';
}

function listLetters() {
  return ['founder', 'hundred', 'member', 'material'].map((key) => Object.assign({ key }, LETTERS[key]));
}

function letterCopy(letter) {
  return LETTERS[normalizeLetter(letter)];
}

function readMeta(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

function letterForInvite(invite) {
  const meta = readMeta(invite && invite.recipient_metadata);
  if (meta.letter === 'founder' || meta.pool === 'founder') return 'founder';
  if (meta.letter === 'material' || meta.letter === 'hundred') return meta.letter;
  return 'hundred';
}

function disclosureBadges(user) {
  const row = user || {};
  const email = String(row.email || '').trim().toLowerCase();
  const tag = String(row.relationship_tag || '').trim().toUpperCase();
  const meta = readMeta(row.invite_metadata);
  const badges = [];
  if (
    row.is_creator === true ||
    FOUNDER_EMAILS.has(email) ||
    meta.pool === 'founder' ||
    meta.role === 'founder' ||
    meta.cohort === 'founder' ||
    meta.cohort === 'FOUNDER'
  ) {
    badges.push({ key: 'founder', label: 'Founder' });
  }
  const cohort = String(meta.cohort || '').trim().toUpperCase();
  if (meta.pool === 'admin' || cohort === '100' || cohort === 'PRIME_100' || cohort === 'PRIME100') {
    badges.push({ key: 'hundred', label: 'The Prime 100' });
  }
  if (tag === 'FAMILY' || tag === 'CLOSE_CONTACT') {
    badges.push({ key: 'family_partner', label: 'Family / Business Partner' });
  }
  return badges;
}

module.exports = {
  disclosureBadges,
  letterCopy,
  letterForInvite,
  listLetters,
  normalizeLetter,
  readMeta
};
