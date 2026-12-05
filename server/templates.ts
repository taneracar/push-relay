// Domain events come in from other services; each type maps to one
// notification. Payload checks live here so a bad publisher is rejected once,
// at ingest, instead of failing on every device.

export interface DomainEvent {
  type: string;
  userId: string;
  data: Record<string, unknown>;
}

export interface Rendered {
  title: string;
  body: string;
  data: Record<string, unknown>;
  priority: 'default' | 'high';
  /** Security alerts go out even during quiet hours. */
  bypassQuietHours: boolean;
  /** Seconds Expo/APNs/FCM may hold the message for an offline device. */
  ttl?: number;
}

export type RenderResult = { ok: true; value: Rendered } | { ok: false; reason: string };

export const EVENT_TYPES = ['message.created', 'order.shipped', 'reminder.due', 'security.alert'] as const;

const MAX_BODY = 140;

function str(data: Record<string, unknown>, key: string): string | null {
  const v = data[key];
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function truncate(text: string, max = MAX_BODY): string {
  const chars = Array.from(text); // count code points so an emoji is never split in half
  return chars.length <= max ? text : chars.slice(0, max - 1).join('') + '…';
}

export function render(event: DomainEvent): RenderResult {
  const d = event.data;
  switch (event.type) {
    case 'message.created': {
      const from = str(d, 'from');
      const text = str(d, 'text');
      const threadId = str(d, 'threadId');
      if (!from || !text || !threadId) return { ok: false, reason: 'message.created needs from, text, threadId' };
      return {
        ok: true,
        value: { title: from, body: truncate(text), data: { url: `/threads/${threadId}` }, priority: 'high', bypassQuietHours: false },
      };
    }
    case 'order.shipped': {
      const orderId = str(d, 'orderId');
      if (!orderId) return { ok: false, reason: 'order.shipped needs orderId' };
      const carrier = str(d, 'carrier');
      return {
        ok: true,
        value: {
          title: 'Your order shipped',
          body: carrier ? `Order #${orderId} is on its way with ${carrier}.` : `Order #${orderId} is on its way.`,
          data: { url: `/orders/${orderId}` },
          priority: 'default',
          bypassQuietHours: false,
          ttl: 24 * 3600,
        },
      };
    }
    case 'reminder.due': {
      const title = str(d, 'title');
      if (!title) return { ok: false, reason: 'reminder.due needs title' };
      return {
        ok: true,
        value: { title: 'Reminder', body: truncate(title), data: { url: '/reminders' }, priority: 'default', bypassQuietHours: false, ttl: 3600 },
      };
    }
    case 'security.alert': {
      const device = str(d, 'device') ?? 'a new device';
      return {
        ok: true,
        value: {
          title: 'New sign-in',
          body: `Your account was used on ${device}. Not you? Open the app to secure it.`,
          data: { url: '/security' },
          priority: 'high',
          bypassQuietHours: true,
        },
      };
    }
    default:
      return { ok: false, reason: `unknown event type: ${event.type}` };
  }
}
