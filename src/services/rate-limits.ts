/** Per-IP limits, counted separately for each route. Counters are in memory, per instance. */
export const AUTH_RATE_LIMIT = { max: 10, timeWindow: '1 minute' };
export const UPLOAD_RATE_LIMIT = { max: 60, timeWindow: '1 minute' };
export const SEARCH_RATE_LIMIT = { max: 60, timeWindow: '1 minute' };
/** Google Places is billed per call; generous enough for typing in the store form. */
export const PLACES_RATE_LIMIT = { max: 120, timeWindow: '1 minute' };
