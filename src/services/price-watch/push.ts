/** Expo's push service: https://docs.expo.dev/push-notifications/sending-notifications/ */
const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
/** Expo accepts at most this many messages in one request. */
export const PUSH_BATCH = 100;
const TIMEOUT_MS = 15_000;

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, string>;
}

/** `gone` means the app was removed or its token replaced, so the phone must be forgotten. */
export type PushResult = { ok: true; ticketId: string } | { ok: false; gone: boolean };

/** The request was refused as a whole, so nothing was sent and it can be tried again. */
export class PushRetryableError extends Error {}

export interface PushSender {
  /** One result per message, in order. */
  send(messages: PushMessage[]): Promise<PushResult[]>;
  /** Tickets whose receipt is not ready yet are missing from the result. */
  receipts(ticketIds: string[]): Promise<Map<string, { ok: boolean; gone: boolean }>>;
}

interface Ticket {
  status: 'ok' | 'error';
  id?: string;
  details?: { error?: string };
}

const isGone = (ticket: Ticket) => ticket.details?.error === 'DeviceNotRegistered';

async function post<T>(url: string, payload: unknown): Promise<T> {
  const accessToken = process.env.EXPO_ACCESS_TOKEN?.trim();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 429 || res.status >= 500) throw new PushRetryableError(`Expo push service answered ${res.status}`);
  if (!res.ok) throw new Error(`Expo push service answered ${res.status}`);
  return ((await res.json()) as { data: T }).data;
}

export const expoPush: PushSender = {
  async send(messages) {
    const tickets = await post<Ticket[]>(
      SEND_URL,
      messages.map((m) => ({ ...m, sound: 'default', channelId: 'price-drops' })),
    );
    return messages.map((_, i) => {
      const ticket = tickets[i];
      if (ticket?.status === 'ok' && ticket.id) return { ok: true, ticketId: ticket.id };
      return { ok: false, gone: ticket ? isGone(ticket) : false };
    });
  },

  async receipts(ticketIds) {
    const receipts = await post<Record<string, Ticket>>(RECEIPTS_URL, { ids: ticketIds });
    return new Map(Object.entries(receipts).map(([id, r]) => [id, { ok: r.status === 'ok', gone: isGone(r) }]));
  },
};
