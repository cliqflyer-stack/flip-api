/** Per-IP limits, counted separately for each route. Counters are in memory, per instance. */
export const AUTH_RATE_LIMIT = { max: 10, timeWindow: '1 minute' };
export const UPLOAD_RATE_LIMIT = { max: 60, timeWindow: '1 minute' };
export const SEARCH_RATE_LIMIT = { max: 60, timeWindow: '1 minute' };
/** Shared deal pages are public and a popular link can be opened by many people behind one address. */
export const SHARE_PAGE_RATE_LIMIT = { max: 120, timeWindow: '1 minute' };
/** Google Places is billed per call; generous enough for typing in the store form. */
export const PLACES_RATE_LIMIT = { max: 120, timeWindow: '1 minute' };
/** Reset emails cost money and can be used to pester a user, so they are tightly limited. */
export const FORGOT_PASSWORD_RATE_LIMIT = { max: 5, timeWindow: '1 hour' };
export const RESET_PASSWORD_RATE_LIMIT = { max: 10, timeWindow: '1 hour' };
/** Enough for a few typos, too few to guess a password on an unlocked phone. */
export const DELETE_ACCOUNT_RATE_LIMIT = { max: 10, timeWindow: '15 minutes' };
/** Refresh is called silently by the app, so allow more than a login. */
export const REFRESH_RATE_LIMIT = { max: 30, timeWindow: '1 minute' };
/** Each call may cost an AI request, so it is tighter than plain search. */
export const AI_SEARCH_RATE_LIMIT = { max: 20, timeWindow: '1 minute' };
/** Making, opening and accepting invitations to a shared list. */
export const LIST_INVITE_RATE_LIMIT = { max: 30, timeWindow: '5 minutes' };
/** A shopper's own lists: one call per tap on a circle, checkbox or quantity button. */
export const LIST_RATE_LIMIT = { max: 240, timeWindow: '1 minute' };
