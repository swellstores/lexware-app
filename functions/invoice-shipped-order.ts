import { findByKey, invoiceKey } from "./lib/documents";
import { DUE_DATE_WAIT_MS, handleEvent } from "./lib/event";
import { awaitsShipment } from "./lib/invoice";
import type { SwellRecord } from "./lib/invoice";
import { invoiceOrder } from "./lib/process";
import { invoicesUnpaid } from "./lib/settings";

export const config: SwellConfig = {
  description: "Create the Lexware invoice for an unpaid order whose payment terms count from its first shipment, when it ships",
  model: {
    events: ["shipment.created", "shipment.updated"],
    // A draft or canceled shipment hasn't shipped
    conditions: { $settings: { connection: { enabled: true } }, draft: { $ne: true }, canceled: { $ne: true } },
  },
};

/**
 * Wholesale Desk can count an order's net days from its first shipment: the order is placed
 * without a due date (`due_from: "shipment"`), which Wholesale Desk sets on this same event.
 * Such an order is left alone when placed (invoice-placed-order) and invoiced here, once it has one
 */
export default async function (req: SwellRequest) {
  return handleEvent(req, async (ctx) => {
    const orderId = req.data.order_id as string | undefined;
    if (!orderId || req.data.draft === true || req.data.canceled === true) {
      return undefined;
    }
    const [order, existing] = await Promise.all([
      ctx.swell.get(`/orders/${orderId}`) as Promise<SwellRecord | null>,
      findByKey(ctx.swell, invoiceKey(orderId)),
    ]);
    if (!order?.id || !invoicesUnpaid(ctx.settings, order) || order.$app?.wholesale_desk?.due_from !== "shipment") {
      return undefined;
    }
    // A later shipment or an update of this one (a tracking number) leaves a finished record
    // alone: a draft would otherwise be read again each time. Only a first try that was cut
    // short, for which Swell delivers this event again, is finished
    if (existing && existing.status !== "pending" && existing.problem_code !== "temporary") {
      return undefined;
    }
    if (awaitsShipment(order)) {
      const firstFailed = req.data.$event?.delivery?.date_first_failed;
      if (!firstFailed || Date.now() - new Date(firstFailed as string).getTime() < DUE_DATE_WAIT_MS) {
        // Thrown, so Swell delivers the event again once Wholesale Desk has had its turn
        throw new Error(`Order ${order.number || orderId} has no due date from its shipment yet`);
      }
      // Wholesale Desk is gone or failing, and a function that keeps failing is switched off.
      // Invoiced as an order without a due date: Lexware applies the contact's or the account's terms
      console.warn(`Order ${order.number || orderId} still has no due date from its shipment after an hour. Invoiced without one`);
    }
    return invoiceOrder(ctx, orderId, String(req.data.$event?.type || "shipment.created"));
  });
}
