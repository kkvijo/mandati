// Optional Telegram HITL channel (Bot API over plain HTTPS, no extra dependency).
// Enabled only when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set in .env.
// Security: decisions are accepted only from the configured chat, and every button carries an
// HMAC bound to (decision, approval id), so a forged callback cannot approve another transaction.
// Partial approval is done in the dashboard (Approvals page); Telegram offers approve-all / reject.
import crypto from 'node:crypto';
import { config } from '../config.js';

const API = (method) => `https://api.telegram.org/bot${config.telegram.token}/${method}`;
const key = crypto.createHash('sha256').update(`mandati-telegram:${config.telegram.token}`).digest();
const mac = (decision, aprId) => crypto.createHmac('sha256', key).update(`${decision}:${aprId}`).digest('hex').slice(0, 12);

export const telegramEnabled = () => Boolean(config.telegram.token && config.telegram.chatId);

let lastError = null;
export const telegramStatus = () => ({ enabled: telegramEnabled(), lastError });

async function call(method, body) {
  const res = await fetch(API(method), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`telegram ${method}: ${data.description || res.status}`);
  return data.result;
}

/** Send an approval request with inline buttons. */
export async function sendApprovalRequest({ approval, payment, request }) {
  if (!telegramEnabled()) return null;
  const lines = payment.items.map((i) => `• ${i.title} ×${i.quantity} — ${i.line_total} ₾`).join('\n');
  const text = [
    '🛡️ Mandati Shield — საჭიროა თქვენი დასტური (HOLD)',
    '',
    `მოთხოვნა: „${request}“`,
    `თანხა: ${payment.amount} ₾ (დაბლოკილია preAuth-ით, ჩამოჭრილი არ არის)`,
    lines,
    '',
    `მიზეზი: ${approval.reasons.join('; ')}`,
    `რისკის ქულა: ${payment.score}/100`,
    '',
    'ნაწილობრივი დასტური: Dashboard → დასტურები.',
  ].join('\n');
  try {
    const msg = await call('sendMessage', {
      chat_id: config.telegram.chatId, text,
      reply_markup: { inline_keyboard: [[
        { text: '✅ დადასტურება', callback_data: `y:${approval.id}:${mac('y', approval.id)}` },
        { text: '❌ უარყოფა', callback_data: `n:${approval.id}:${mac('n', approval.id)}` },
      ]] },
    });
    lastError = null;
    return msg.message_id;
  } catch (e) {
    lastError = e.message;
    console.error('[shield]', e.message);
    return null;
  }
}

/**
 * Long-poll Telegram for button presses.
 * @param {(aprId:string, decision:'approve'|'reject', by:string) => Promise<string>} onDecision returns a short result text
 */
export function startTelegramPolling(onDecision) {
  if (!telegramEnabled()) return;
  let offset = 0;
  const loop = async () => {
    try {
      const updates = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['callback_query'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        const cq = u.callback_query;
        if (!cq) continue;
        const [d, aprId, sig] = String(cq.data || '').split(':');
        const fromChat = String(cq.message?.chat?.id ?? '');
        let result;
        if (fromChat !== String(config.telegram.chatId)) result = 'უცნობი ჩატი — უარყოფილია';
        else if (!aprId || !sig || sig !== mac(d, aprId)) result = 'ღილაკის ხელმოწერა არასწორია';
        else {
          try { result = await onDecision(aprId, d === 'y' ? 'approve' : 'reject', `telegram:${cq.from?.id}`); } catch (e) { result = `შეცდომა: ${e.message}`; }
        }
        await call('answerCallbackQuery', { callback_query_id: cq.id, text: result.slice(0, 190) }).catch(() => {});
        if (cq.message) await call('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        if (cq.message) await call('sendMessage', { chat_id: cq.message.chat.id, text: `🛡️ ${result}`, reply_to_message_id: cq.message.message_id }).catch(() => {});
      }
      lastError = null;
    } catch (e) {
      lastError = e.message;
      await new Promise((r) => setTimeout(r, 5000));
    }
    setImmediate(loop);
  };
  loop();
}
